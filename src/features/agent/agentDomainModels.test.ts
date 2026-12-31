// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { catalogProduct, projectCatalogSelection } from '@shared/providers/catalogSelection'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import { firstRunModelSelection } from './firstRunModelSelection'
import type { ProviderCatalogModel, ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import type { PromptModuleSourcePage } from '@shared/assets/promptModuleSource'
import {
  GOOGLE_IMAGE_MODELS,
  OPENAI_IMAGE_MODELS,
  type DiscoveredModalityCatalogDto,
  type ModalitySettingsSnapshotDto,
} from '@shared/contracts/modalityRouting'
import {
  CURATED_GOOGLE_LIVE_MODELS,
  CURATED_GOOGLE_STT_MODELS,
  CURATED_GOOGLE_TTS_MODELS,
  CURATED_OPENAI_LIVE_MODELS,
  CURATED_OPENAI_STT_MODELS,
  CURATED_OPENAI_TTS_MODELS,
} from '@shared/contracts/voiceRouting'
import type { ProviderQuotaChannel } from '@shared/providers/providerQuota'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import type { BackendType, ModelOption } from '@/store'
import {
  buildSelectionAiModelOptions,
  parseSelectionAiPreferences,
  resolveSelectionAiExecutionProfile,
} from '../selection-ai/selectionAiExecutionProfile'
import {
  buildSkillBodyFileContent,
  normalizeSkillDraftProfile,
  skillAssetToDraftProfile,
  skillDraftProfileToFileAsset,
  type SkillDraftProfile,
} from '../selection-ai/skillAssetContract'
import {
  buildModalityPickerChannels,
  buildModalityRoutingBlocks,
  resolveLiveVideoModelDisplay,
  resolveModalitySlotSelection,
} from './modalityRoutingBlocks'
import {
  formatCatalogContextWindow,
  formatCatalogModelDisplayName,
  groupCatalogModelsByFamily,
  groupModalityModelsByFamily,
  resolveModelReleaseTimestamp,
  shouldDisplayFamilyGroups,
  shouldDisplayModalityFamilyGroups,
} from './modelCatalogGrouping'
import { presentProviderQuotaPools } from './providerQuotaPoolPresentation'
import { readFullPromptModuleSource } from './readPromptModuleSource'

describe('modalityRoutingBlocks', () => {
  const uiText = (text: string) => text

  function baseSettings(): ModalitySettingsSnapshotDto {
    return {
      channels: {
        google: {
          providerId: 'google', configured: true, hasEnabledApiKey: true,
          protocol: 'google_native', supportsImageGeneration: true, supportsImageEdit: true,
        },
        openai: {
          providerId: 'openai', configured: true, hasEnabledApiKey: true,
          protocol: 'openai_official', supportsImageGeneration: true, supportsImageEdit: true,
        },
      },
      imageGeneration: {
        execution: 'auto',
        preferenceRecognized: true,
        openaiModel: 'gpt-image-2.6-sunburst',
        googleModel: 'gemini-nano-banana-2.1',
      },
      videoGeneration: { execution: 'auto' },
      voice: {
        channels: {
          'google-vertex': {
            channelId: 'google-vertex', configured: false, hasEnabledApiKey: false, protocol: 'unconfigured',
            supportsSpeechToText: false, supportsStreamingStt: false, supportsTextToSpeech: false, supportsLiveVoice: false,
          },
          google: {
            channelId: 'google', configured: true, hasEnabledApiKey: true, protocol: 'google_native',
            supportsSpeechToText: true, supportsStreamingStt: true, supportsTextToSpeech: true, supportsLiveVoice: true,
          },
          deepseek: {
            channelId: 'deepseek', configured: false, hasEnabledApiKey: false, protocol: 'unconfigured',
            supportsSpeechToText: false, supportsStreamingStt: false, supportsTextToSpeech: false, supportsLiveVoice: false,
          },
          openai: {
            channelId: 'openai', configured: true, hasEnabledApiKey: true, protocol: 'openai_official',
            supportsSpeechToText: true, supportsStreamingStt: true, supportsTextToSpeech: true, supportsLiveVoice: true,
          },
        },
        speechToText: {
          execution: 'auto', preferenceRecognized: true, openaiModel: 'gpt-4o-transcribe',
          googleModel: 'gemini-4-transcribe', streaming: false, recognitionLanguage: 'auto', dictationBufferEnabled: true,
        },
        textToSpeech: {
          execution: 'auto', preferenceRecognized: true, openaiModel: 'gpt-4o-mini-tts', openaiVoice: 'marin',
          googleModel: 'gemini-3.5-flash-tts', googleVoice: 'Kore', deepseekVoice: 'zh_female_qingxin', cacheMode: 'persistent',
        },
        live: {
          execution: 'auto', preferenceRecognized: true, openaiModel: 'gpt-realtime-1.5', openaiVoice: 'marin',
          googleModel: 'gemini-3.8-live', googleVoice: 'Kore', transcriptMode: 'card',
          recordingMode: 'transcript_only', recordingScope: 'both',
        },
        microphoneDeviceId: 'default',
      },
    }
  }

  function sampleCatalog(): DiscoveredModalityCatalogDto {
    return {
      updatedAt: 1700000000000,
      videoChannels: ['api_local', 'plugin:hbs.demo:local'],
      channels: [{
        channelId: 'api_local', local: true, displayName: 'Local Comfy / Whisper (127.0.0.1)',
        providerFamily: 'openai', isRelay: true, configured: true, hasEnabledApiKey: true,
        supportsImageGeneration: true, supportsSpeechToText: true, supportsStreamingStt: false,
        supportsTextToSpeech: true, supportsLiveVoice: false, models: [],
      }],
      modalityProviders: [{
        channelId: 'plugin:hbs.demo:local',
        provider: {
          id: 'local', label: '本地影音插件', description: '本地 Whisper / CosyVoice / Wan',
          modalities: ['stt', 'tts', 'image', 'video'], mcpServer: 'media', local: true,
          models: [
            { id: 'whisper-large-v3', label: 'Whisper Large V3', modalities: ['stt'] },
            { id: 'cosyvoice-v2', label: 'CosyVoice V2', modalities: ['tts'] },
            { id: 'wan-2.1', label: 'Wan 2.1', modalities: ['video'] },
          ],
          voices: [{ id: 'zh_anchor', label: '主播女声' }, { id: 'zh_warm', label: '温柔旁白' }],
        },
      }],
    }
  }

  it.each([
    ['qwen', 'qwen3.5-omni-flash-realtime', 'qwen3.8-omni-flash-realtime'],
    ['xai', 'grok-voice-3.0', 'grok-voice-3.0'],
    ['doubao_voice', 'doubao-seeduplex-3.0', 'doubao-seed-realtime-1.0'],
  ] as const)('offers %s only in live voice and previews the actual recommended target', async (provider, preset, target) => {
    const { voiceModelUpdate } = await import('./modalitySettings')
    const settings = baseSettings()
    const catalog = sampleCatalog()
    const session = { id: 's', title: '', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { apiProvider: provider === 'doubao_voice' ? 'volcengine' : provider } }
    const channel = { ...catalog.channels[0]!, channelId: provider, providerFamily: provider, governed: true,
      automaticTargets: { [preset]: target }, automaticDefaults: [target], local: false, isRelay: false, supportsLiveVoice: true,
      supportsSpeechToText: false, supportsTextToSpeech: false, models: [{ id: target, label: target, capabilities: ['live'] as const }] }
    const discovered = { ...catalog, channels: [channel] }
    for (const slot of ['stt', 'tts'] as const) {
      expect(buildModalityPickerChannels(slot, settings, discovered, uiText).some(c => c.channelId === provider)).toBe(false)
    }
    const channels = buildModalityPickerChannels('live', settings, discovered, uiText)
    expect(resolveModalitySlotSelection('live', settings, channels, session)).toMatchObject({
      execution: 'auto', selectedChannelId: provider, selectedModelId: target, activeModel: { id: target },
    })
    expect(resolveLiveVideoModelDisplay(settings, discovered, uiText, session)).toMatchObject({
      activeLiveProvider: provider, off: provider === 'xai', chosen: { id: provider === 'xai' ? '' : target },
    })
    const selection = voiceModelUpdate('live', { kind: 'model', channelId: provider, providerFamily: provider, modelId: target })
    expect(selection).toEqual({ voice: { live: { channelId: provider, execution: provider,
      ...(provider === 'qwen' && { qwenModel: target }), ...(provider === 'doubao_voice' && { doubaoVoiceModel: target }) } } })
  })

  it('separates Muse image, video and live models in the governed picker', () => {
    const catalog = sampleCatalog()
    const models = [
      { id: 'muse-image-2.0', label: 'Image', capabilities: ['image'] as const },
      { id: 'muse-video-2.0', label: 'Video', capabilities: ['video'] as const },
      { id: 'muse-realtime-voice-1.0', label: 'Voice', capabilities: ['live'] as const },
    ]
    const meta = { ...catalog.channels[0]!, channelId: 'meta_muse', providerFamily: 'meta_muse' as const, governed: true,
      isRelay: false, supportsLiveVoice: true, supportsVideoGeneration: true, supportsSpeechToText: false, supportsTextToSpeech: false, models }
    const discovered = { ...catalog, channels: [meta], videoChannels: ['meta_muse'] }
    for (const model of models) {
      const choices = buildModalityPickerChannels(model.capabilities[0], baseSettings(), discovered, uiText)
      expect(choices.find(row => row.channelId === 'meta_muse')?.models.map(item => item.id)).toEqual([model.id])
    }
  })

  it('offers Gemini Live 1 only on the Developer API and keeps the existing default', () => {
    const channels = buildModalityPickerChannels('live', baseSettings(), sampleCatalog(), uiText)
    const google = channels.find(channel => channel.channelId === 'google')
    expect(google?.defaultModelId).toBe('gemini-live-1')
    expect(google?.models.map(m => m.id)).toContain('gemini-live-1')
    expect(channels.find(channel => channel.channelId === 'google-vertex')?.models.map(m => m.id)).not.toContain('gemini-live-1')
  })

  it.each([
    ['stt', CURATED_GOOGLE_STT_MODELS, CURATED_OPENAI_STT_MODELS],
    ['tts', CURATED_GOOGLE_TTS_MODELS, CURATED_OPENAI_TTS_MODELS],
    ['live', CURATED_GOOGLE_LIVE_MODELS, CURATED_OPENAI_LIVE_MODELS],
  ] as const)(
    'populates curated %s voice models instead of image models for google and openai channels',
    (slot, expectedGoogle, expectedOpenAI) => {
      const channels = buildModalityPickerChannels(slot, baseSettings(), sampleCatalog(), uiText)
      const google = channels.find((item) => item.channelId === 'google')
      const openai = channels.find((item) => item.channelId === 'openai')
      expect(google?.models.map((item) => item.id)).toEqual(expectedGoogle.map((item) => item.id))
      expect(openai?.models.map((item) => item.id)).toEqual(expectedOpenAI.map((item) => item.id))
      const imageIds = new Set([...GOOGLE_IMAGE_MODELS, ...OPENAI_IMAGE_MODELS].map((item) => item.id))
      expect(google?.models.some((item) => imageIds.has(item.id))).toBe(false)
      expect(openai?.models.some((item) => imageIds.has(item.id))).toBe(false)
    },
  )

  it('includes local zero-key api_* and plugin:* channels and resolves custom selections without auto fallback', () => {
    const catalog = sampleCatalog()
    for (const slot of ['stt', 'tts', 'image', 'video'] as const) {
      const channels = buildModalityPickerChannels(slot, baseSettings(), catalog, uiText)
      expect(channels.find((ch) => ch.channelId === 'api_local')).toMatchObject({ kind: 'custom-api', isLocal: true, ready: true })
      expect(channels.find((ch) => ch.channelId === 'plugin:hbs.demo:local')).toMatchObject({ kind: 'plugin', providerFamily: 'plugin', isLocal: true, ready: true })
    }

    const settings: ModalitySettingsSnapshotDto = {
      ...baseSettings(),
      imageGeneration: { ...baseSettings().imageGeneration, execution: 'api_local', channelId: 'api_local', openaiModel: 'flux.1-dev' },
      videoGeneration: { execution: 'plugin:hbs.demo:local', channelId: 'plugin:hbs.demo:local', model: 'wan-2.1' },
    }
    const imageResolved = resolveModalitySlotSelection('image', settings, buildModalityPickerChannels('image', settings, catalog, uiText))
    expect(imageResolved).toMatchObject({ execution: 'api_local', selectedChannelId: 'api_local', selectedModelId: 'flux.1-dev' })

    const videoResolved = resolveModalitySlotSelection('video', settings, buildModalityPickerChannels('video', settings, catalog, uiText))
    expect(videoResolved.execution).toBe('plugin:hbs.demo:local')
    expect(videoResolved.activeChannel?.displayName).toBe('本地影音插件')
    expect(videoResolved.activeModel?.id).toBe('wan-2.1')
  })

  it('uses only discovered 3D models and matching plugin declarations, and isolates automatic selection', () => {
    const channelId = 'tencent_hunyuan', local = 'plugin:hbs.demo:mesh'
    const catalog: DiscoveredModalityCatalogDto = {
      updatedAt: 1,
      channels: [{ ...sampleCatalog().channels[0]!, channelId, providerFamily: channelId, configured: true, hasEnabledApiKey: true,
        supportsModel3dGeneration: true, models: [{ id: 'hy-3d-3.6', label: 'Hy3D 3.6', capabilities: ['model3d'] }] }],
      modalityProviders: [{ channelId: local, provider: {
        id: 'mesh', label: 'Local mesh', local: true, modalities: ['model3d', 'image'], mcpServer: 'local',
        models: [{ id: 'img', label: 'Image', modalities: ['image'] }, { id: 'mesh', label: 'Model', modalities: ['model3d'] }],
      } }],
    }
    const channels = buildModalityPickerChannels('model3d', baseSettings(), catalog, uiText)
    expect(channels.map(c => c.models.map(row => row.id))).toEqual([['hy-3d-3.6'], ['mesh']])
    const settings: ModalitySettingsSnapshotDto = { ...baseSettings(), model3dGeneration: { execution: local, channelId: local, model: 'mesh' } }
    expect(resolveModalitySlotSelection('model3d', settings, channels).activeModel?.id).toBe('mesh')
    expect(resolveModalitySlotSelection('model3d', { ...settings, model3dGeneration: {
      execution: 'auto', model: 'mesh', channelId: local,
    } }, channels)).toEqual({ execution: 'auto' })
  })

  it('shows video-only registration and leaves manual-only channels distinct from advertised video models', () => {
    const base = sampleCatalog().channels[0]!
    const video = { id: 'seedance', label: 'Seedance', capabilities: ['video'] } as const
    const catalog: DiscoveredModalityCatalogDto = {
      updatedAt: 1,
      channels: [
        { ...base, channelId: 'local-8189', local: true, models: [video] },
        { ...base, channelId: 'volcengine', providerFamily: 'volcengine', local: false, supportsVideoGeneration: true, models: [video] },
        { ...base, channelId: 'api_chat', supportsVideoGeneration: false, acceptsVideoModelId: true },
      ],
    }
    const settings: ModalitySettingsSnapshotDto = { ...baseSettings(),
      videoGeneration: { execution: 'volcengine', channelId: 'volcengine', model: 'ep-manual' } }
    const channels = buildModalityPickerChannels('video', settings, catalog, uiText)
    expect(channels.find(c => c.channelId === 'local-8189')).toMatchObject({ isLocal: true, ready: true })
    expect(channels.find(c => c.channelId === 'api_chat')).toMatchObject({ manualVideo: true, ready: false })
    expect(resolveModalitySlotSelection('video', settings, channels)).toMatchObject({
      execution: 'volcengine', selectedChannelId: 'volcengine', selectedModelId: 'ep-manual',
    })
  })

  it('keeps Gemini video fallback and governed discovery separate from Vertex and custom services', () => {
    const settings: ModalitySettingsSnapshotDto = { ...baseSettings(),
      videoGeneration: { execution: 'google', channelId: 'google', model: 'veo-3.1-generate-001' } }
    const fallback = buildModalityPickerChannels('video', settings, null, uiText)
    expect(fallback.find(c => c.channelId === 'google')?.models.map(item => item.id)).toEqual(['gemini-omni-1.2-flash'])
    expect(fallback.find(c => c.channelId === 'google-vertex')?.models.map(item => item.id)).toEqual([
      'gemini-omni-1.2-flash', 'veo-3.1-generate-001', 'veo-3.1-fast-generate-001', 'veo-3.1-lite-generate-001',
    ])
    const video = { id: 'veo-3.1-generate-001', label: 'Veo', capabilities: ['video'] } as const
    const stale = { ...sampleCatalog().channels[0]!, governed: true, acceptsVideoModelId: true, models: [video] }
    const channels = buildModalityPickerChannels('video', settings, {
      updatedAt: 1, videoChannels: ['google', 'api_local'],
      channels: [{ ...stale, channelId: 'google', providerFamily: 'google', isRelay: false, local: false }, stale],
    }, uiText)
    expect(channels.find(c => c.channelId === 'google')).toMatchObject({ models: [], ready: false })
    expect(channels.find(c => c.channelId === 'api_local')).toMatchObject({ models: [{ id: video.id }], ready: true })
    expect(resolveModalitySlotSelection('video', settings, channels)).toMatchObject({
      selectedChannelId: 'google', selectedModelId: video.id, activeModel: undefined,
    })
  })

  it('renders video routing block and plugin TTS voice options', () => {
    const catalog = sampleCatalog()
    const commonProps = {
      discoveredCatalog: catalog, profile: null, session: null, busy: false, popup: null,
      setPopup: vi.fn(), onOpenModalityPicker: vi.fn(), uiText, onSectionChange: vi.fn(),
      onUpdateSettings: vi.fn(), onUpdateProfile: vi.fn(), onPatchSession: vi.fn(),
    }

    const videoBlocks = buildModalityRoutingBlocks({ ...commonProps, route: '视频', modalitySettings: baseSettings() })
    expect(videoBlocks).toHaveLength(1)
    expect(videoBlocks[0].content).toBeDefined()

    const pluginTtsSettings: ModalitySettingsSnapshotDto = {
      ...baseSettings(),
      voice: {
        ...baseSettings().voice!,
        textToSpeech: {
          ...baseSettings().voice!.textToSpeech,
          execution: 'plugin:hbs.demo:local', channelId: 'plugin:hbs.demo:local',
          openaiModel: 'cosyvoice-v2', openaiVoice: 'zh_anchor',
        },
      },
    }
    const voiceBlocks = buildModalityRoutingBlocks({ ...commonProps, route: '语音', modalitySettings: pluginTtsSettings })
    const ttsCard = voiceBlocks.find((block) => block.title === '语音朗读（TTS）')
    const personaRow = ttsCard?.rows?.find((row) => String(row.label).includes('朗读音色'))
    expect(personaRow?.label).toBe('朗读音色 · 本地影音插件')
    expect(personaRow?.ddOptions?.map((opt) => opt.name)).toEqual(['主播女声 (zh_anchor)', '温柔旁白 (zh_warm)'])

    const liveCard = voiceBlocks.find((block) => block.title === '实时语音通话（Live）')
    const eagernessRow = liveCard?.rows?.find((row) => row.label === '接话积极度')
    expect(eagernessRow?.segs?.map((seg) => ({ name: seg.name, on: seg.on }))).toEqual([
      { name: '自动', on: true },
      { name: '低', on: false },
      { name: '中', on: false },
      { name: '高', on: false },
    ])
    eagernessRow?.segs?.[3]?.click?.({} as never)
    expect(commonProps.onUpdateSettings).toHaveBeenLastCalledWith({ voice: { live: { speechEagerness: 'high' } } })
    eagernessRow?.segs?.[0]?.click?.({} as never)
    expect(commonProps.onUpdateSettings).toHaveBeenLastCalledWith({ voice: { live: { speechEagerness: null } } })
  })

  it('previews the session channel and its automatic default independently of stored manual models', () => {
    const settings = baseSettings()
    const session = { id: 's', title: '', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { apiProvider: 'openai' } }
    const channels = buildModalityPickerChannels('tts', settings, sampleCatalog(), uiText)
    expect(resolveModalitySlotSelection('tts', settings, channels, session)).toMatchObject({
      execution: 'auto', selectedChannelId: 'openai', selectedModelId: 'gpt-realtime-2.1-mini',
    })
    const restricted = channels.map(channel => ({ ...channel, automaticAllowed: channel.channelId !== 'openai' }))
    expect(resolveModalitySlotSelection('tts', settings, restricted, session)).toEqual({ execution: 'auto' })
    expect(resolveModalitySlotSelection('tts', settings, channels.filter(c => !c.ready), session)).toEqual({ execution: 'auto' })
    const image = buildModalityPickerChannels('image', settings, sampleCatalog(), uiText)
    expect(resolveModalitySlotSelection('image', settings, image, session).selectedChannelId).toBe('openai')
    expect(resolveModalitySlotSelection('image', settings, image, { ...session, metadata: { preferredApiProvider: 'deepseek' } }))
      .toEqual({ execution: 'auto' })
    expect(resolveModalitySlotSelection('image', settings, image, { ...session,
      metadata: { ...session.metadata, preferredBackendType: 'native_agent', preferredApiProvider: 'google', preferredModelId: 'api_google::gemini-helium' } }))
      .toMatchObject({ execution: 'auto', selectedChannelId: 'google' })
    const live = buildModalityPickerChannels('live', settings, sampleCatalog(), uiText)
    expect(resolveModalitySlotSelection('live', settings, live, session).selectedModelId).toBe('gpt-realtime-2.1')
    const google = { ...session, metadata: { apiProvider: 'google' } }
    expect(resolveModalitySlotSelection('live', settings, live, google)).toMatchObject({
      selectedChannelId: 'google', selectedModelId: 'gemini-live-1',
    })
    expect(resolveModalitySlotSelection('live', settings, live.filter(c => c.channelId !== 'google'), google))
      .toEqual({ execution: 'auto' })
  })

  it('does not advertise a Vertex STT default when the catalog excludes both Transcribe 1 endpoints', () => {
    const catalog = sampleCatalog()
    const vertex = { ...catalog.channels[0]!, channelId: 'google-vertex', governed: true, automaticDefaults: ['gemini-4-live'] }
    for (const streaming of [false, true]) {
      const base = baseSettings()
      const settings = { ...base, voice: { ...base.voice!, speechToText: { ...base.voice!.speechToText, streaming } } }
      const channels = buildModalityPickerChannels('stt', settings, { ...catalog, channels: [vertex] }, uiText)
      const cloud = channels.find(c => c.channelId === 'google-vertex')!
      expect(cloud.defaultModelId).toBeUndefined()
      expect(cloud.defaultModelLabel).toBeUndefined()
      expect(cloud.models).toEqual([])
      expect(channels.find(c => c.channelId === 'google')?.defaultModelLabel).toContain('Gemini Transcribe')
    }
  })

  it('populates defaultModelLabel for official stt/tts/live/image channels and switches Google STT default for streaming', () => {
    const batchSettings = baseSettings()
    const batchStt = buildModalityPickerChannels('stt', batchSettings, sampleCatalog(), uiText)
    expect(batchStt.find((c) => c.channelId === 'google-vertex')?.defaultModelLabel).toBe('Gemini Transcribe 1')
    expect(batchStt.find((c) => c.channelId === 'google')?.defaultModelLabel).toBe('Gemini Transcribe 1')
    expect(batchStt.find((c) => c.channelId === 'deepseek')?.defaultModelLabel).toBe('DeepSeek ASR')
    expect(batchStt.find((c) => c.channelId === 'openai')?.defaultModelLabel).toBe('GPT Transcribe')
    expect(batchStt.find((c) => c.channelId === 'api_local')?.defaultModelLabel).toBeUndefined()
    expect(batchStt.find((c) => c.channelId === 'plugin:hbs.demo:local')?.defaultModelLabel).toBeUndefined()

    const streamSettings: ModalitySettingsSnapshotDto = {
      ...batchSettings,
      voice: { ...batchSettings.voice!, speechToText: { ...batchSettings.voice!.speechToText, streaming: true } },
    }
    const streamStt = buildModalityPickerChannels('stt', streamSettings, sampleCatalog(), uiText)
    expect(resolveModalitySlotSelection('stt', streamSettings, streamStt).selectedModelId).toBe('gemini-transcribe-live-1')
    expect(streamStt.find((c) => c.channelId === 'google-vertex')?.defaultModelLabel).toBe('Gemini Transcribe Live 1')
    expect(streamStt.find((c) => c.channelId === 'google')?.defaultModelLabel).toBe('Gemini Transcribe Live 1')

    const tts = buildModalityPickerChannels('tts', batchSettings, sampleCatalog(), uiText)
    expect(tts.find((c) => c.channelId === 'google')?.defaultModelLabel).toBe('Gemini 3.8 Flash TTS')
    expect(tts.find((c) => c.channelId === 'deepseek')?.defaultModelLabel).toBe('DeepSeek TTS')
    expect(tts.find((c) => c.channelId === 'openai')?.defaultModelLabel).toBe('GPT Realtime 2.1 Mini')

    const live = buildModalityPickerChannels('live', batchSettings, sampleCatalog(), uiText)
    expect(live.find((c) => c.channelId === 'google-vertex')?.defaultModelLabel).toBe('Gemini 4 Live')
    expect(live.find((c) => c.channelId === 'openai')?.defaultModelLabel).toBe('GPT Realtime 2.1')

    const image = buildModalityPickerChannels('image', batchSettings, sampleCatalog(), uiText)
    expect(image.find((c) => c.channelId === 'google')?.defaultModelLabel).toBe('Gemini Nano Banana 3')
    expect(image.find((c) => c.channelId === 'openai')?.defaultModelLabel).toBe('GPT Image 2.6 Flare')
  })
})

describe('first-run model defaults', () => {
  const config = { apiKeys: [], legacyContextWindowOverridesPresent: false }
  function row(id: string, capabilities: ProviderCatalogModel['capabilities'] = ['chat']): ProviderCatalogModel {
    return { id, provider: 'fixture', displayName: id, supportsThinking: false, capabilities }
  }
  function catalog(models: ProviderCatalogModel[]): ProviderModelCatalogSnapshot {
    return { provider: 'fixture', models, enabledModelIds: models.map(model => model.id), status: 'ready', checkedAt: 1, updatedAt: 1 }
  }

  it.each([
    'https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1', 'https://api.moonshot.cn/anthropic',
  ])('avoids retiring Kimi choices on first run and preserves an existing default at %s', baseUrl => {
    const snapshot = catalog([
      ...['kimi-k2.6', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed'].map(id => ({ ...row(id), lifecycle: 'deprecated' as const })),
      row('kimi-k3'), row('kimi-k3.1-pro'), row('kimi-k3.1-pro-highspeed'),
    ])
    expect(firstRunModelSelection('moonshotai', { ...config, baseUrl }, snapshot)).toEqual({
      enabled: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'], defaultId: '',
    })
    expect(firstRunModelSelection('moonshotai', { ...config, baseUrl, defaultModel: 'kimi-k2.6' }, snapshot).defaultId).toBe('kimi-k2.6')
  })

  it('covers all official API channels and leaves unrelated models in the full directory', () => {
    const examples: Record<typeof OFFICIAL_API_PROVIDER_PRESETS[number]['id'], string[]> = {
      openai: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
      google: ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'],
      'google-vertex': ['google/gemini-4-neon', 'google/gemini-4-carbon'],
      anthropic: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
      deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
      xai: ['grok-4.7'],
      qwen: ['qwen4-max', 'qwen3.8-flash', 'qwen-plus'],
      moonshotai: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
      zhipuai: ['glm-5.4', 'glm-5.3-flash', 'glm-5.3-flashx'],
      minimax: ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash'],
      volcengine: ['doubao-seed-2-2-turbo-261215', 'doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-pro-260915'],
      tencent_hunyuan: ['hy4', 'hy4-flash'],
      xiaomi_mimo: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
      meta_muse: ['muse-ember-1.1', 'muse-wonder-1.0', 'muse-spark-1.3'],
    }
    for (const { id, defaultEndpoint } of OFFICIAL_API_PROVIDER_PRESETS) {
      const expected = examples[id]
      const models = [...expected, 'unknown-product', 'unlisted-preview'].map(name => row(name))
      expect(firstRunModelSelection(id, { ...config, baseUrl: defaultEndpoint }, catalog(models)).enabled, id)
        .toEqual([...expected].sort())
    }
  })

  it.each([
    ['openai', 'gpt-6.2-astra', 'gpt-6.3-astra'],
    ['google', 'gemini-4-helium', 'gemini-helium'],
    ['google-vertex', 'google/gemini-3.5-flash-tts', 'google/gemini-3.8-flash-tts'],
    ['anthropic', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
    ['deepseek', 'deepseek-v4-flash', 'deepseek-flash'],
    ['xai', 'grok-4.6', 'grok-4.7'],
    ['qwen', 'qwen3.8-max', 'qwen4-max'],
    ['moonshotai', 'kimi-k3.9-pro', 'kimi-k3.10-pro'],
    ['zhipuai', 'glm-5.3', 'glm-5.4'],
    ['minimax', 'MiniMax-M3', 'MiniMax-M4'],
    ['volcengine', 'doubao-seed-2-1-pro-260628', 'doubao-seed-2-1-pro-260915'],
    ['tencent_hunyuan', 'hy3', 'hy4'],
    ['xiaomi_mimo', 'mimo-v2.5-flash', 'mimo-v2.6-flash'],
    ['meta_muse', 'muse-spark-1.2', 'muse-spark-1.3'],
  ])('picks the newer %s release in either order and allows an older manual choice', (provider, previous, latest) => {
    const rows = [previous, latest, latest + '-preview'].map(id => row(id, id.includes('tts') ? ['tts'] : ['chat']))
    const projection = projectCatalogSelection(provider, rows, { selection: { preset: 'recommended' } }, true)
    expect(projection.enabled).toEqual([latest])
    expect(firstRunModelSelection(provider, config, catalog(rows.reverse())).enabled).toEqual([latest])
    const selection = projection.edit([latest], [latest, previous])
    expect(projectCatalogSelection(provider, rows, { selection }, true).enabled).toEqual([latest, previous].sort())
  })

  it('keeps only Luna after individual opt-outs, even when older chat, speech and image releases are present', () => {
    const rows = [
      row('gpt-6-luna'), row('gpt-6.3-astra'), row('gpt-6.2-astra'), row('gpt-6.2-sol'), row('gpt-6.1-sol'),
      row('gpt-6.1-terra'), row('gpt-5.6-terra'), row('gpt-image-2.6-flare', ['image']), row('gpt-image-2.5-flare', ['image']),
      row('gpt-realtime-2.1', ['live']), row('gpt-realtime-1.5', ['live']), row('gpt-live-1.2', ['live']), row('gpt-live-1.1', ['live']),
    ]
    let view = projectCatalogSelection('openai', rows, { selection: { preset: 'recommended' } }, true)
    const candidates = view.enabled.filter(id => id !== 'gpt-6-luna')
    for (const id of candidates) {
      const after = view.enabled.filter(value => value !== id)
      const selection = view.edit(view.enabled, after)
      view = projectCatalogSelection('openai', [...rows].reverse(), { selection }, true)
      expect(view.enabled).toEqual(after)
    }
    expect(view.enabled).toEqual(['gpt-6-luna'])
    const selection = view.edit(view.enabled, [...view.enabled, 'gpt-6.3-astra'])
    expect(projectCatalogSelection('openai', rows, { selection }, true).enabled).toEqual(['gpt-6-luna', 'gpt-6.3-astra'])
  })

  it('selects the Gemini API lineup without duplicates, old previews, incompatible products or inactive scopes', () => {
    const rows = [
      row('gemini-helium', ['chat', 'stt']), row('gemini-4-helium'), row('gemini-4-argon'), row('gemini-4-hydrogen'),
      row('gemini-4-neon'), row('gemini-4-carbon'), row('gemini-4-live', ['live']), row('gemini-live-1', ['live']),
      row('gemini-3.5-transcribe', ['stt']), row('gemini-transcribe-1', ['stt']), row('gemini-transcribe-live-1', ['stt', 'stt-stream']),
      row('gemini-3.8-flash-tts', ['tts']), row('gemini-3.8-flash-lite-tts', ['tts']), row('gemini-2.5-flash-preview-tts', ['tts']),
      row('gemini-nano-banana-3', ['image']), row('gemini-omni-1.2-flash', ['video']), row('gemini-3.1-flash-image', ['image']),
      { ...row('gemini-nano-banana-4', ['image']), incompleteScope: true }, row('gemini-nano-banana-5', []),
    ]
    const expected = ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-live-1', 'gemini-transcribe-1',
      'gemini-transcribe-live-1', 'gemini-3.8-flash-tts', 'gemini-nano-banana-3', 'gemini-omni-1.2-flash'].sort()
    expect(firstRunModelSelection('google', config, catalog(rows)).enabled).toEqual(expected)
    const projection = projectCatalogSelection('google', rows, { selection: { preset: 'recommended' } }, true)
    const selection = projection.edit(expected, [...expected.filter(id => id !== 'gemini-live-1'), 'gemini-4-argon'])
    expect(selection).toEqual({ preset: 'recommended', pinned: ['gemini-4-argon'], excluded: ['gemini-live-1'] })
    const refreshed = projectCatalogSelection('google', [...rows.reverse(), row('gemini-5-neon')], { selection }, true)
    expect(refreshed.enabled).toEqual([...expected.filter(id => !['gemini-live-1', 'gemini-4-neon'].includes(id)), 'gemini-5-neon', 'gemini-4-argon'].sort())
  })

  it('picks distinct chat roles and matching executor defaults without opting into every snapshot or specialty', () => {
    const rows = [
      ...Array.from({ length: 120 }, (_, i) => row(`gpt-5.${i}-2026-01-01`)),
      row('gpt-6.2-sol'), row('gpt-6.2-mini'), row('gpt-6.4-sol-preview'), row('gpt-6.3-codex'),
      row('gpt-transcribe', ['stt']), row('gpt-realtime-2.1-mini', ['tts', 'live']),
      row('gpt-realtime-2.1', ['live']), row('gpt-image-2.6-flare', ['image']),
      row('whisper-1', ['stt']), row('embedding', []),
    ]
    const expected = { defaultId: '', enabled: ['gpt-6.2-sol', 'gpt-image-2.6-flare',
      'gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-transcribe'] }
    expect(firstRunModelSelection('openai', config, catalog(rows))).toEqual(expected)
    expect(firstRunModelSelection('openai', config, catalog(rows.reverse()))).toEqual(expected)
  })

  it('only suggests present, eligible capabilities and respects explicit none and unavailable saved selections', () => {
    const snapshot = catalog([
      row('gemini-4-neon'), row('gemini-4-flash'), row('gemini-transcribe-1', ['stt']),
      row('gemini-transcribe-live-1', ['stt', 'stt-stream']), row('gemini-4-live', []),
      { ...row('gemini-3.8-flash-tts', ['tts']), availability: 'stale' },
      { ...row('gemini-9'), lifecycle: 'deprecated' }, { ...row('gemini-8'), availability: 'removed' },
    ])
    expect(firstRunModelSelection('google', { ...config,
      modelPolicy: { hidden: ['gemini-4-neon'], manualOnly: ['gemini-transcribe-live-1'] } }, snapshot))
      .toEqual({ defaultId: '', enabled: ['gemini-4-neon', 'gemini-3.8-flash-tts', 'gemini-transcribe-1', 'gemini-transcribe-live-1'].sort() })
    expect(firstRunModelSelection('google', { ...config, modelAllowlistMode: 'explicit', modelAllowlist: [] }, snapshot).enabled).toEqual([])
    expect(firstRunModelSelection('google', { ...config, modelAllowlistUnavailable: true, modelAllowlist: ['private'] }, snapshot).enabled).toEqual(['private'])
  })

  it('compares successors per operation, including the Google transcription numbering restart', () => {
    const rows = [
      row('gemini-3.5-transcribe', ['stt']), row('gemini-transcribe-1', ['stt']),
      row('gemini-3.5-transcribe-live', ['stt', 'stt-stream']), row('gemini-transcribe-live-1', ['stt', 'stt-stream']),
      row('gemini-3.0-pro'), row('gemini-3.0-flash'), { ...row('gemini-4-carbon', ['stt']), catalogSource: 'official_reference' as const },
      row('gemini-4-hydrogen', ['stt']), row('audiochat-1', ['live', 'tts']), row('audiochat-2', ['live']),
    ]
    const selection = firstRunModelSelection('google', { ...config, modelPolicy: { selection: { preset: 'current' } } }, catalog(rows))
    expect(selection.enabled).toEqual(['audiochat-1', 'audiochat-2', 'gemini-3.0-flash', 'gemini-3.0-pro',
      'gemini-4-hydrogen', 'gemini-transcribe-1', 'gemini-transcribe-live-1'])
    expect(selection.defaultId).toBe('')
    expect(projectCatalogSelection('google', rows.slice(0, 1), {}, true).enabled).toEqual(['gemini-3.5-transcribe'])
  })

  it('keeps current parallel tracks, dates, variants and opt-in exceptions separate through upgrades', () => {
    const current = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra']
    const rows = [...current, 'gpt-6.2-astra', 'gpt-6.3-astra-healthcare', 'gpt-6.4-astra-preview', 'gpt-5.3-codex-cyber']
      .map(id => row(id))
    const media = ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']
    rows.push(...media.map(id => row(id, ['image'])), row('gpt-image-2.5-flare', ['image']))
    const first = projectCatalogSelection('openai', rows, {}, true)
    expect(first.enabled).toEqual([...current, ...media].sort())
    const selection = first.edit(first.enabled,
      [...first.enabled.filter(id => id !== 'gpt-6-luna'), 'gpt-6.2-astra'])
    expect(selection).toEqual({ preset: 'current', pinned: ['gpt-6.2-astra'], excluded: ['gpt-6-luna'] })
    rows.push(row('gpt-6.4-astra'), row('gpt-6.5-terra'))
    const second = projectCatalogSelection('openai', rows.reverse(), { selection }, true, 'gpt-6.1-terra')
    expect(second.enabled).toEqual(['gpt-6.2-astra', 'gpt-6.4-astra', 'gpt-6.1-terra', 'gpt-6.5-terra', 'gpt-6.2-sol', ...media].sort())
    expect(firstRunModelSelection('openai', config, catalog(rows)).defaultId).toBe('')
  })

  it('restores the best non-excluded release without pinning it, but still allows intentional older pins', () => {
    const models = ['gpt-6-luna', 'gpt-6.3-luna', 'gpt-6.4-luna'].map(id => row(id))
    const excluded = ['gpt-6.3-luna', 'gpt-6.4-luna']
    const view = projectCatalogSelection('openai', models, { selection: { preset: 'current', excluded } }, true)
    expect(view.enabled).toEqual(['gpt-6-luna'])
    const selection = view.edit(view.enabled, [...view.enabled, 'gpt-6.3-luna'])
    expect(selection).toEqual({ preset: 'current', excluded: ['gpt-6.4-luna'] })
    const restored = projectCatalogSelection('openai', models, { selection }, true)
    expect(restored.enabled).toEqual(['gpt-6.3-luna'])
    expect(restored.edit(restored.enabled, [...restored.enabled, 'gpt-6-luna']).pinned).toEqual(['gpt-6-luna'])
    expect(projectCatalogSelection('openai', [...models, row('gpt-6.5-luna')], { selection }, true).enabled)
      .toEqual(['gpt-6.5-luna'])
  })

  it('never promotes a date or deployment revision to a GPT generation', () => {
    for (const modelVersion of ['20261202', '17', 'v7']) {
      const models = [{ ...row('gpt-4o'), modelVersion }, row('o3'), row('gpt-5.2')]
      expect(projectCatalogSelection('openai', models, {}, true).enabled).toEqual(['gpt-4o', 'gpt-5.2', 'o3'])
      expect(projectCatalogSelection('openai', [...models, row('gpt-7-astra')], {}, true).enabled).toEqual(['gpt-7-astra'])
    }
  })

  it('updates only the eligible branch and keeps a saved chat choice across a release', () => {
    const models = [
      ...['gpt-6-luna', 'gpt-6.3-luna', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-7-astra', 'gpt-ada'].map(id => row(id)),
      ...['gpt-realtime-2.1', 'gpt-realtime-2.2', 'gpt-realtime-2.3-preview', 'gpt-realtime-2.2-mini'].map(id => row(id, ['live'])),
    ]
    const result = projectCatalogSelection('openai', models, { selection: { preset: 'current', excluded: ['gpt-realtime-2.2'] } }, true)
    expect(result.enabled).toEqual(['gpt-6.2-sol', 'gpt-6.3-luna', 'gpt-7-astra', 'gpt-ada', 'gpt-realtime-2.1', 'gpt-realtime-2.2-mini'])
    const saved = firstRunModelSelection('openai', { ...config, defaultModel: 'gpt-6-luna' }, catalog(models))
    expect(saved.defaultId).toBe('gpt-6-luna')
    expect(saved.enabled).toContain('gpt-6-luna')
    expect(saved.enabled).toContain('gpt-6.3-luna')
  })

  it('uses declared releases and scoped canonical identities without using a family as a replacement rule', () => {
    const models = [
      { ...row('first-99'), productLine: 'studio', modelVersion: 'v1' },
      { ...row('second-3'), productLine: 'studio', modelVersion: 'v2' },
      { ...row('second-3-mini'), productLine: 'studio', modelVersion: 'v2' },
      { ...row('gpt-6-luna'), catalogHints: { family: 'gpt' } },
      { ...row('gpt-6.2-sol'), catalogHints: { family: 'gpt' } },
      { ...row('deployment'), catalogHints: { canonical_model_id: 'openai/gpt-6.3-luna' } },
      { ...row('unrelated'), catalogHints: { canonical_model_id: 'another/gpt-8-sol' } },
    ]
    expect(projectCatalogSelection('openai', models, {}, true).enabled)
      .toEqual(['deployment', 'gpt-6.2-sol', 'second-3', 'second-3-mini', 'unrelated'])
    expect(projectCatalogSelection('openai', models, {}, false).enabled).toEqual([])
  })

  it('compares versions only within a branch, even when the vendor has one family or no undated stable ID', () => {
    const lineup = (provider: string, ...ids: string[]) => firstRunModelSelection(provider,
      { ...config, modelPolicy: { selection: { preset: 'current' } } }, catalog(ids.map(id => row(id))))
    expect(lineup('anthropic', 'claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-opus-5-1', 'claude-haiku-4-5-20251001',
      'claude-mythos-6-preview', 'claude-fable-5').enabled).toEqual([
      'claude-fable-5', 'claude-haiku-4-5-20251001', 'claude-mythos-6-preview', 'claude-opus-5-1', 'claude-sonnet-5-5',
    ])
    expect(lineup('google', 'gemini-4-neon-preview', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen',
      'gemini-4.1-carbon-preview', 'gemini-4.2-new-preview').enabled).toEqual([
      'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4.2-new-preview',
    ])
    expect(lineup('google', 'gemini-3.0-pro-preview', 'gemini-3.0-pro').enabled).toEqual(['gemini-3.0-pro'])
    expect(catalogProduct('deepseek', { id: 'deepseek-flash', displayName: 'DeepSeek-V4.1-Flash' }))
      .toMatchObject({ release: '4.1', branchId: 'deepseek:chat:deepseek-flash' })
  })

  it('does not guess between deployments on a relay, and preserves a fixed chat default', () => {
    const relay = { ...config, baseUrl: 'https://relay.example/v1' }
    const snapshot = catalog([row('a'), row('b'), row('gpt-realtime-2.1', ['live'])])
    expect(firstRunModelSelection('openai', relay, snapshot)).toEqual({ enabled: [], defaultId: '' })
    expect(firstRunModelSelection('openai', { ...relay, defaultModel: 'b' }, snapshot))
      .toEqual({ enabled: ['b'], defaultId: 'b' })
    expect(firstRunModelSelection('api_relay', config, catalog([row('only')]))).toEqual({ enabled: ['only'], defaultId: '' })
    expect(firstRunModelSelection('openai', { ...config, modelAllowlist: ['only'], modelAllowlistMode: 'explicit' },
      catalog([row('only')]))).toEqual({ enabled: ['only'], defaultId: '' })
  })
})

describe('modelCatalogGrouping', () => {
  it('groups OpenAI models by official family with newest version first and handles incomplete dates', () => {
    const groups = groupCatalogModelsByFamily([
      { id: 'o3-2025-04-16', releaseDate: '2025-04-16T00:00:00.000Z' },
      { id: 'o3', releaseDate: '2025-04-16T00:00:00.000Z' },
      { id: 'gpt-6.1-terra', releaseDate: '2026-10-20T00:00:00.000Z' },
      { id: 'gpt-6.1-sol-healthcare', releaseDate: '2026-10-20T00:00:00.000Z' },
      { id: 'gpt-6.2-sol-healthcare', releaseDate: '2026-11-24T00:00:05.000Z' },
      { id: 'gpt-6.2-sol', releaseDate: '2026-11-24T00:00:00.000Z' },
      { id: 'gpt-6.2-astra', releaseDate: '2026-11-24T00:00:00.000Z' },
      { id: 'gpt-6-luna', releaseDate: '2026-09-04T00:00:00.000Z' },
    ])
    expect(groups.map((group) => group.familyName)).toEqual(['GPT-6.2', 'GPT-6.1', 'GPT-6', 'o3'])
    expect(groups[0]!.models.map((model) => model.id)).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.2-sol-healthcare'])
    expect(groups[3]!.models.map((model) => model.id)).toEqual(['o3', 'o3-2025-04-16'])
    expect(shouldDisplayFamilyGroups(groups)).toBe(true)

    const versionOrder = [
      { id: 'gpt-6.3-sol', releaseDate: '2026-12-10' },
      { id: 'gpt-6-luna', releaseDate: '2026-09-04' },
      { id: 'gpt-6-luna-healthcare', releaseDate: '2026-12-08' },
      { id: 'gpt-6.1-terra', releaseDate: '2026-12-01' },
      { id: 'gpt-6.2-astra', releaseDate: '2026-11-24' },
      { id: 'gpt-5.6', releaseDate: '2026-08-01' },
    ]
    for (const input of [versionOrder, [...versionOrder].reverse()]) {
      const sorted = groupCatalogModelsByFamily(input)
      expect(sorted.map((group) => group.familyName)).toEqual(['GPT-6.3', 'GPT-6.2', 'GPT-6.1', 'GPT-6', 'GPT-5.6'])
      expect(sorted[3]!.latestReleaseTimestamp).toBe(Date.UTC(2026, 11, 8))
    }

    expect(groupCatalogModelsByFamily([
      { id: 'openai/gpt-6.9', releaseDate: '2026-12-10' },
      { id: 'gemini-4-neon', releaseDate: '2026-12-08' },
      { id: 'gpt-6.10', releaseDate: '2026-12-01' },
    ]).map((group) => group.familyName)).toEqual(['GPT-6.10', 'Gemini 4', 'GPT-6.9'])

    expect(groupCatalogModelsByFamily([
      { id: 'o3-2025-04-16' }, { id: 'o3' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' },
    ]).map((group) => group.familyName)).toEqual(['GPT-6.2', 'o3'])
  })

  it('groups Gemini, Claude, and gateway-prefixed models and keeps tiny catalogs flat', () => {
    const gemini = groupCatalogModelsByFamily([
      { id: 'gemini-flash-lite-latest' }, { id: 'gemini-pro-latest' },
      { id: 'nano-banana-pro-preview', releaseDate: '2026-10-20' },
      { id: 'gemini-robotics-er-2-preview', releaseDate: '2026-10-01' },
      { id: 'gemini-2.5-pro', releaseDate: '2025-06-17' },
      { id: 'gemini-3.5-flash', releaseDate: '2026-05-19' },
      { id: 'gemini-3.8-flash', releaseDate: '2026-09-02' },
      { id: 'gemini-4-argon', releaseDate: '2026-10-13' },
      { id: 'gemini-4-neon', releaseDate: '2026-11-18' },
      { id: 'gemini-4-carbon', releaseDate: '2026-10-25' },
      { id: 'gemini-helium', releaseDate: '2026-12-18' },
    ])
    expect(gemini.map((group) => ({ kind: group.kind, familyName: group.familyName }))).toEqual([
      { kind: 'family', familyName: 'Gemini 4' },
      { kind: 'family', familyName: 'Gemini 3' },
      { kind: 'family', familyName: 'Gemini 2.5' },
      { kind: 'aliases', familyName: undefined },
      { kind: 'specialized', familyName: undefined },
    ])
    expect(gemini[0]!.models.map((m) => m.id)).toEqual(['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'])
    expect(projectCatalogSelection('google', [
      { id: 'gemini-helium', capabilities: ['chat'] },
      { id: 'gemini-3.8-flash', capabilities: ['chat'] },
    ], { selection: { preset: 'current' } }, true).enabled).toEqual(['gemini-helium'])
    expect(projectCatalogSelection('google-vertex', [
      { id: 'google/gemini-helium', capabilities: ['chat'] },
      { id: 'google/gemini-3.8-flash', capabilities: ['chat'] },
    ], { selection: { preset: 'current' } }, true).enabled).toEqual(['google/gemini-helium'])

    const claude = groupCatalogModelsByFamily([
      { id: 'claude-sonnet-4-5-20250929' },
      { id: 'claude-sonnet-4-6', modelVersion: '2026-03-13' },
      { id: 'claude-opus-5-5', releaseDate: '2026-09-22' },
      { id: 'claude-sonnet-5-5', releaseDate: '2026-09-28' },
    ])
    expect(claude.map((g) => g.familyName)).toEqual(['Claude 5.5', 'Claude 4.6', 'Claude 4.5'])
    expect(resolveModelReleaseTimestamp({ id: 'claude-sonnet-4-5-20250929' })).toBe(Date.UTC(2025, 8, 29))

    const deepseek = groupCatalogModelsByFamily([
      { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro' },
      { id: 'vendor/deepseek-v4.1-flash' }, { id: 'deepseek-tts' }, { id: 'deepseek-asr' },
      { id: 'private', label: 'DeepSeek-V4.1-Flash' },
    ])
    expect(deepseek.map(group => group.kind)).toEqual(['family', 'specialized', 'other'])
    expect(deepseek[0]!.familyName).toBe('DeepSeek V4')
    expect(deepseek[0]!.models.map(row => row.id).sort()).toEqual(['deepseek-flash', 'deepseek-v4-pro', 'vendor/deepseek-v4.1-flash'])
    expect(groupCatalogModelsByFamily([{ id: 'deepseek-flash', label: 'DeepSeek-V5-Flash' }])[0]?.familyName).toBe('DeepSeek V5')
    expect(shouldDisplayFamilyGroups(groupCatalogModelsByFamily([
      { id: 'deepseek-flash', releaseDate: '2026-09-10' },
      { id: 'deepseek-v4-pro', releaseDate: '2026-08-01' },
    ]))).toBe(false)

    expect(groupCatalogModelsByFamily([
      { id: 'opencode/gpt-6.2-sol', releaseDate: '2026-11-24' },
      { id: 'openrouter/openai/gpt-5.4:free', releaseDate: '2026-03-05' },
      { id: 'publishers/anthropic/models/claude-opus-5-5@default', releaseDate: '2026-09-22' },
      { id: 'opencode/gemini-4-neon', releaseDate: '2026-11-18' },
    ]).map((g) => g.familyName)).toEqual(['GPT-6.2', 'Gemini 4', 'Claude 5.5', 'GPT-5.4'])
  })

  it('groups image, voice, and video/audio modality families and formats display names and context windows', () => {
    expect(groupModalityModelsByFamily([{ id: 'gpt-live-1.2' }, { id: 'gpt-live-2.1-mini' }, { id: 'gpt-realtime-2.1' }])
      .map(group => group.familyName)).toEqual(expect.arrayContaining(['GPT Live 1.2', 'GPT Live 2.1', 'GPT Realtime 2.1']))
    const googleImages = groupModalityModelsByFamily([
      { id: 'gemini-nano-banana-2.1' }, { id: 'gemini-3-pro-image' }, { id: 'gemini-3.1-flash-lite-image' },
      { id: 'gemini-2.5-flash-image' }, { id: 'gemini-3-pro-image-preview' }, { id: 'gemini-3.1-flash-image-preview' },
      { id: 'gemini-3.1-flash-image' }, { id: 'gemini-nano-banana-3' }, { id: 'imagen-4.0-generate-001' },
    ])
    expect(googleImages.map((g) => g.familyName)).toEqual(['Nano Banana 3', 'Nano Banana 2', 'Nano Banana Pro', 'Nano Banana 1', 'Imagen 4'])
    expect(googleImages[1]!.models.map((m) => m.id)).toEqual([
      'gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image-preview',
    ])
    expect(shouldDisplayModalityFamilyGroups(googleImages)).toBe(true)

    const openaiImages = groupModalityModelsByFamily([
      { id: 'gpt-image-2.6-sunburst' }, { id: 'gpt-image-2.6-flare' }, { id: 'gpt-image-2.5-sunburst' },
      { id: 'gpt-image-2.5-flare' }, { id: 'gpt-image-2' }, { id: 'gpt-image-1.5' },
      { id: 'gpt-image-1-mini' }, { id: 'chatgpt-image-latest' }, { id: 'dall-e-3' },
    ])
    expect(openaiImages.map((g) => g.familyName)).toEqual(['GPT Image 2.6', 'GPT Image 2.5', 'GPT Image 2', 'GPT Image 1', 'ChatGPT Image', 'DALL·E'])

    expect(groupModalityModelsByFamily([
      { id: 'gemini-3.5-transcribe' }, { id: 'gemini-3.5-transcribe-live' }, { id: 'gemini-transcribe-1' },
      { id: 'gemini-transcribe-live-1' }, { id: 'gemini-4-carbon' }, { id: 'gemini-4-hydrogen' },
    ]).map((g) => g.familyName)).toEqual(['Gemini Transcribe 1', 'Gemini 4', 'Gemini 3.5 Transcribe'])
    expect(groupModalityModelsByFamily([
      { id: 'whisper-1' }, { id: 'gpt-4o-mini-transcribe' }, { id: 'gpt-4o-transcribe' }, { id: 'gpt-transcribe' },
    ]).map((g) => g.familyName)).toEqual(['GPT Transcribe', 'Whisper'])
    expect(groupModalityModelsByFamily([
      { id: 'gemini-3.1-flash-live-preview' }, { id: 'gemini-3.8-live' }, { id: 'gemini-4-live' }, { id: 'gemini-live-1' },
    ]).map((g) => g.familyName)).toEqual(['Gemini Live 1', 'Gemini 4 Live', 'Gemini 3.8 Live', 'Gemini 3.1 Live'])
    expect(shouldDisplayModalityFamilyGroups(groupModalityModelsByFamily([
      { id: 'gemini-3.8-flash-tts' }, { id: 'gemini-3.8-flash-lite-tts' },
    ]))).toBe(false)

    expect(groupModalityModelsByFamily([
      { id: 'veo-3.0-generate-001' }, { id: 'veo-3.1-generate-001' }, { id: 'veo-3.1-fast-generate-001' },
      { id: 'gemini-omni-1.2-flash' }, { id: 'sora-2' }, { id: 'sora-2-pro' },
      { id: 'wan-2.1-t2v-14b' }, { id: 'wan2.6-t2v' }, { id: 'imagen-4.0-generate-001' },
      { id: 'lyria-002' }, { id: 'lyria-realtime-exp' },
    ]).map((g) => g.familyName)).toEqual([
      'Veo 3.1', 'Veo 3', 'Wan 2.6', 'Wan 2.1', 'Sora 2', 'Gemini Omni 1.2', 'Imagen 4', 'Lyria 2', 'Lyria',
    ])

    expect(formatCatalogModelDisplayName('gpt-6.2-sol', 'GPT-6.2-Sol')).toBe('GPT-6.2 Sol')
    expect(formatCatalogModelDisplayName('o3-2025-04-16', 'o3-2025-04-16')).toBe('o3 (2025-04-16)')
    expect(formatCatalogModelDisplayName('claude-sonnet-4-6')).toBe('Claude Sonnet 4.6')

    const passthroughText = ((s: string) => s) as PrototypeText
    const openaiLiveModality = {
      imageGeneration: { execution: 'auto', preferenceRecognized: true, googleModel: 'gemini-3.1-flash-image', openaiModel: 'gpt-image-2.6-flare' },
      channels: {},
      voice: {
        speechToText: { execution: 'deepseek', preferenceRecognized: true, googleModel: 'gemini-transcribe-1', openaiModel: 'gpt-transcribe' },
        textToSpeech: { execution: 'deepseek', preferenceRecognized: true, cacheMode: 'persistent', googleModel: 'gemini-3.8-flash-tts', openaiModel: 'gpt-realtime-2.1-mini', deepseekVoice: 'stella', googleVoice: 'Kore', openaiVoice: 'marin' },
        live: { execution: 'openai', preferenceRecognized: true, transcriptMode: 'card', recordingScope: 'both', recordingMode: 'persistent', googleModel: 'gemini-4-live', openaiModel: 'gpt-realtime-2.1', videoModel: 'gpt-live-1.2', googleVoice: 'Kore', openaiVoice: 'marin' },
        channels: {
          openai: { channelId: 'openai', configured: true, hasEnabledApiKey: true, protocol: 'openai_official', supportsSpeechToText: true, supportsStreamingStt: true, supportsTextToSpeech: true, supportsLiveVoice: true },
        },
      },
    } as unknown as ModalitySettingsSnapshotDto
    const governedWithoutVideoModel: DiscoveredModalityCatalogDto = {
      updatedAt: 1,
      channels: [{
        channelId: 'openai', displayName: 'OpenAI', providerFamily: 'openai', isRelay: false,
        configured: true, hasEnabledApiKey: true, governed: true,
        supportsImageGeneration: true, supportsSpeechToText: true, supportsStreamingStt: true, supportsTextToSpeech: true, supportsLiveVoice: true,
        models: [{ id: 'gpt-realtime-2.1', label: 'GPT Realtime 2.1', capabilities: ['live', 'tts'] }],
      }],
    }
    const unenabledDisplay = resolveLiveVideoModelDisplay(openaiLiveModality, governedWithoutVideoModel, passthroughText)
    expect(unenabledDisplay.savedNotEnabled).toBe(true)
    expect(unenabledDisplay.chosen).toEqual({ id: 'gpt-live-1.2', label: 'GPT Live 1.2 · 运行时未启用' })

    const governedWithVideoModel: DiscoveredModalityCatalogDto = {
      ...governedWithoutVideoModel,
      channels: [{
        ...governedWithoutVideoModel.channels[0]!,
        models: [
          { id: 'gpt-realtime-2.1', label: 'GPT Realtime 2.1', capabilities: ['live', 'tts'] },
          { id: 'gpt-live-1.2', label: 'GPT Live 1.2', capabilities: ['live'] },
        ],
      }],
    }
    const enabledDisplay = resolveLiveVideoModelDisplay(openaiLiveModality, governedWithVideoModel, passthroughText)
    expect(enabledDisplay.savedNotEnabled).toBe(false)
    expect(enabledDisplay.chosen).toEqual({ id: 'gpt-live-1.2', label: 'GPT Live 1.2' })
    expect(formatCatalogModelDisplayName('opencode/gpt-6.2-sol')).toBe('GPT-6.2 Sol')
    expect(formatCatalogModelDisplayName('private-custom-id')).toBe('private-custom-id')
    expect(formatCatalogModelDisplayName('gemini-omni-1.2-flash')).toBe('Gemini Omni 1.2 Flash')
    expect(formatCatalogModelDisplayName('wan2.6-t2v')).toBe('Wan 2.6 T2V')

    expect(formatCatalogContextWindow(1_048_576)).toBe('1M')
    expect(formatCatalogContextWindow(1_050_000)).toBe('1.05M')
    expect(formatCatalogContextWindow(524_288)).toBe('512K')
    expect(formatCatalogContextWindow(204_800)).toBe('200K')
    expect(formatCatalogContextWindow(131_072)).toBe('128K')
    expect(formatCatalogContextWindow(65_536)).toBe('64K')
  })
})

describe('providerQuotaPoolPresentation', () => {
  const text: PrototypeText = (value, vars) => value.replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars?.[key] ?? ''))
  const channel = (id: string, reading?: ProviderQuotaChannel['reading']): ProviderQuotaChannel => ({
    id: `pool:key:${id}`, provider: 'pool', name: `Private member ${id}`, source: 'none',
    status: reading ? 'ready' : 'unavailable', checkedAt: 10, reading,
  })

  it.each([false, true])('shows every currency for a single DeepSeek identity regardless of order (reversed: %s)', (reversed) => {
    const balances = [{ id: 'CNY', currency: 'CNY', amount: '90.10' }, { id: 'USD', currency: 'USD', amount: '0.00' }]
    const row: ProviderQuotaChannel = {
      ...channel('one', { windows: [], balances: reversed ? [...balances].reverse() : balances }),
      provider: 'deepseek', source: 'deepseek_balance',
    }
    const [pool] = presentProviderQuotaPools([row], 'zh-CN', text)
    expect(pool.presentation.summary).toContain('¥90.10')
    expect(pool.presentation.summary).toContain('$0.00')
    expect(pool.presentation.balances.map((balance) => balance.value)).toEqual(expect.arrayContaining(['¥90.10', '$0.00']))
  })

  it('deduplicates shared billing accounts, separates channels/currencies/windows, and exposes unknown and stale members', () => {
    const [googlePool] = presentProviderQuotaPools([{
      id: 'google:billing:account', provider: 'google', name: 'Account', credentialIds: ['a', 'b', 'c'],
      source: 'google_web', status: 'ready', checkedAt: 10,
      reading: { windows: [], balances: [{ id: 'prepaid', currency: 'USD', amount: '11.17' }] },
    }], 'zh-CN', text)
    expect(googlePool.members).toHaveLength(1)
    expect(googlePool.presentation.summary).toContain('$11.17')
    expect(googlePool.presentation.summary).not.toContain('$33.51')

    const rows = [
      channel('one', { windows: [{ id: 'weekly', durationSeconds: 604800, usedPercent: 80 }], balances: [{ id: 'balance', currency: 'USD', amount: '5' }] }),
      {
        ...channel('two', {
          windows: [{ id: 'weekly', durationSeconds: 604800, usedPercent: 10 }, { id: 'daily', durationSeconds: 86400, usedPercent: 60 }],
          balances: [{ id: 'balance', currency: 'USD', amount: '9' }, { id: 'balance', currency: 'CNY', amount: '50' }],
        }),
        status: 'stale' as const,
      },
      channel('new'),
    ]
    const [pool] = presentProviderQuotaPools(rows, 'zh-CN', text, { pool: 'Configured channel' })
    expect(pool.name).toBe('Configured channel')
    expect(pool.presentation.summary).toContain('20–90%')
    expect(pool.presentation.summary).toContain('$5–$9')
    expect(pool.presentation.summary).toContain('¥50')
    expect(pool.presentation.windows.every((window) => window.usedPercent === undefined)).toBe(true)
    expect(pool.presentation.subtitle).toContain('1 个身份额度未知')
    expect(pool.presentation.subtitle).toContain('1 个身份未更新')
    expect(JSON.stringify(pool.presentation)).not.toContain('Private member')
    expect(pool.presentation.summary).not.toContain('$14')

    expect(presentProviderQuotaPools([channel('a'), { ...channel('b'), provider: 'other' }], 'zh-CN', text, { pool: 'Gateway', other: 'Gateway' })
      .map((group) => group.provider)).toEqual(['pool', 'other'])
  })

  it('presents OpenAI costs separately from web credit balances and counts stale observations once per identity', () => {
    const reading: ProviderQuotaChannel['reading'] = {
      windows: [], balances: [],
      costs: { scope: 'organization', startTime: Date.UTC(2026, 10, 1), endTime: Date.UTC(2026, 10, 9), amounts: [{ currency: 'USD', amount: '12.34', listAmount: '18.20' }] },
    }
    const costRows: ProviderQuotaChannel[] = ['a', 'b'].map((id) => ({ ...channel(id, reading), provider: 'openai', source: 'openai_costs' }))
    const [costPool] = presentProviderQuotaPools(costRows, 'zh-CN', text)
    expect(costPool.presentation.summary).toContain('累计消费 · 整个组织')
    expect(costPool.presentation.summary).toContain('$12.34')
    expect(costPool.presentation.summary).not.toContain('$24.68')
    expect(costPool.presentation.costs[0]?.note).toContain('折扣前 $18.20')
    expect(costPool.presentation.summary).not.toContain('$18.20')
    reading.costs!.amounts = []
    expect(presentProviderQuotaPools([costRows[0]], 'zh-CN', text)[0].presentation.summary).toContain('暂无费用记录')

    const combined: ProviderQuotaChannel[] = [
      { ...channel('credit', { windows: [], balances: [{ id: 'openai_credit', currency: 'USD', amount: '198.96' }] }), provider: 'openai', source: 'openai_web', credentialIds: ['same-key'], status: 'stale', reason: 'openai_balance_paused' },
      { ...channel('costs', { windows: [], balances: [], costs: { scope: 'organization', startTime: Date.UTC(2026, 10, 1), endTime: Date.UTC(2026, 10, 9), amounts: [{ currency: 'USD', amount: '0.04' }] } }), provider: 'openai', source: 'openai_costs', credentialIds: ['same-key'], status: 'stale', reason: 'rate_limited' },
    ]
    const stale = presentProviderQuotaPools(combined, 'zh-CN', text)[0].presentation
    expect(stale.summary).toContain('API 信用余额')
    expect(stale.subtitle).toContain('1 个身份未更新')
    expect(stale.subtitle).not.toContain('2 个身份未更新')
    combined[0].status = 'ready'; combined[0].reason = undefined
    combined[1].status = 'unavailable'; combined[1].reading = undefined
    const partial = presentProviderQuotaPools(combined, 'zh-CN', text)[0].presentation
    expect(partial.summary).toContain('$198.96')
    expect(partial.subtitle).not.toContain('个身份额度未知')
    expect(partial.notice).toContain('限流')
  })

  it('presents spend_control reached across single, full-pool, mixed, and partially unknown pools', () => {
    const codexRow = (id: string, usedPercent: number | null, spendControlReached: boolean): ProviderQuotaChannel => ({
      id: `openai-codex:oauth:${id}`, provider: 'openai-codex', name: id, source: 'codex_usage',
      status: 'ready', checkedAt: 10, observedAt: 10,
      reading: {
        windows: usedPercent === null ? [] : [{ id: 'codex:primary_window', durationSeconds: 18000, usedPercent }],
        balances: [], spendControlReached,
      },
    })

    const [enterprise] = presentProviderQuotaPools([codexRow('enterprise', null, true)], 'zh-CN', text)
    expect(enterprise.presentation.summary).toBe('已达支出上限')
    expect(enterprise.presentation.details).toContainEqual({ name: '支出控制', value: '已达上限' })

    const [allLimited] = presentProviderQuotaPools([codexRow('first', 20, true), codexRow('second', 20, true)], 'zh-CN', text)
    expect(allLimited.presentation.summary).toBe('已达支出上限')
    expect(allLimited.presentation.windows).toEqual([])
    expect(allLimited.presentation.subtitle).toContain('2 个身份')

    const limited = codexRow('limited', 20, true)
    const [mixed] = presentProviderQuotaPools([limited, codexRow('healthy', 50, false)], 'zh-CN', text)
    expect(mixed.presentation.summary).toBe('5 小时额度 · 剩余 50% · 支出控制 · 1 个身份已达上限')
    expect(mixed.presentation.notice).toBe('1 个身份已达支出上限')
    expect(mixed.presentation.windows).toEqual([{ name: '5 小时额度', value: '剩余 50%', usedLabel: '剩余 50%', note: undefined }])

    const [partialUnknown] = presentProviderQuotaPools([
      limited,
      { id: 'openai-codex:oauth:unknown', provider: 'openai-codex', name: 'Unknown', source: 'codex_usage', status: 'unavailable', checkedAt: 10 },
    ], 'zh-CN', text)
    expect(partialUnknown.presentation.summary).toBe('支出控制 · 1 个身份已达上限')
    expect(partialUnknown.presentation.windows).toEqual([])
    expect(partialUnknown.presentation.subtitle).toContain('1 个身份额度未知')
  })
})

describe('readFullPromptModuleSource', () => {
  const base: PromptModuleSourcePage = {
    id: 'module', scope: 'profile', name: 'Module', manifestPath: 'manifest', sourceKind: 'file',
    revision: `sha256:${'a'.repeat(64)}`, offset: 0, nextOffset: 3, totalLength: 9, content: '  A',
  }

  it('continues every page at the initial exact revision and rejects revision drift or incomplete pages', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce({ ...base, offset: 3, nextOffset: null, content: '\r\nB  C' })
    const result = await readFullPromptModuleSource({ id: 'module', scope: 'profile', sessionId: 'side' }, { readPromptModuleSource: read })
    expect(result.content).toBe('  A\r\nB  C')
    expect(read).toHaveBeenNthCalledWith(2, { id: 'module', scope: 'profile', sessionId: 'side', offset: 3, expectedRevision: base.revision })

    const changed = vi.fn().mockResolvedValueOnce(base).mockRejectedValueOnce(new Error('prompt_module_source_changed'))
    await expect(readFullPromptModuleSource({ id: 'module' }, { readPromptModuleSource: changed })).rejects.toThrow('读取期间发生变化')

    const incomplete = vi.fn().mockResolvedValue({ ...base, nextOffset: null })
    await expect(readFullPromptModuleSource({ id: 'module' }, { readPromptModuleSource: incomplete })).rejects.toThrow('prompt_module_source_incomplete')
  })
})

describe('Selection AI direct-model execution profile', () => {
  function model(input: Readonly<{
    id: string
    backendType: BackendType
    channelType: ModelOption['channelType']
    available?: boolean
    providerId?: string
  }>): ModelOption {
    return {
      id: input.id,
      modelId: `${input.id}-model`,
      name: input.id,
      provider: input.backendType === 'native_agent' ? 'OpenAI' : input.backendType,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      channelName: input.channelType === 'api' ? 'OpenAI API' : `${input.backendType} CLI`,
      channelType: input.channelType,
      backendType: input.backendType,
      available: input.available ?? true,
    }
  }

  const direct = model({ id: 'api-openai', backendType: 'native_agent', channelType: 'api', providerId: 'openai' })
  const externalModels = (['claude_code', 'codex', 'grok_build'] as const).map((backendType) => model({
    id: `external-${backendType}`,
    backendType,
    channelType: 'cli',
  }))

  function resolve(input: Partial<Parameters<typeof resolveSelectionAiExecutionProfile>[0]> = {}) {
    return resolveSelectionAiExecutionProfile({
      surface: 'documents',
      availableModels: [direct],
      selectedModel: direct.id,
      selectedBackendType: 'native_agent',
      thinkingTier: 'mid',
      ...input,
    })
  }

  it('exposes only API-backed direct model candidates', () => {
    expect(buildSelectionAiModelOptions([
      ...externalModels,
      direct,
      model({ id: 'native-cli-shaped', backendType: 'native_agent', channelType: 'cli', providerId: 'openai' }),
    ])).toEqual([expect.objectContaining({ id: direct.id, backendType: 'native_agent', providerId: 'openai' })])
  })

  it('keeps Host-owned OpenAI subscription transport as a direct model candidate', () => {
    const openAiSubscription = model({ id: 'api-openai-codex', backendType: 'native_agent', channelType: 'api', providerId: 'openai-codex' })
    expect(buildSelectionAiModelOptions([openAiSubscription])).toEqual([
      expect.objectContaining({ id: openAiSubscription.id, backendType: 'native_agent', providerId: 'openai-codex' }),
    ])
  })

  it.each(['claude_code', 'codex', 'grok_build', 'unknown'])(
    'drops stale %s preference routing while preserving thinking intent',
    (backendType) => {
      const manifest = parseSelectionAiPreferences(JSON.stringify({
        version: 1,
        surfaces: { documents: { modelOptionId: direct.id, backendType, thinkingTier: 'high' } },
      }))
      expect(manifest.surfaces.documents).toEqual({ thinkingTier: 'high' })
    },
  )

  it.each(['claude_code', 'codex', 'grok_build'] as const)(
    'does not restore a %s current selection even when its id collides with a direct model',
    (selectedBackendType) => {
      expect(resolve({
        availableModels: [...externalModels, direct],
        selectedModel: direct.id,
        selectedBackendType,
      })).toMatchObject({ source: 'fallback', modelOptionId: direct.id, backendType: 'native_agent' })
    },
  )

  it('does not let a forged external preference claim a direct candidate', () => {
    expect(resolve({
      preference: { modelOptionId: direct.id, backendType: 'codex' } as unknown as Parameters<typeof resolveSelectionAiExecutionProfile>[0]['preference'],
    })).toMatchObject({ source: 'workbench-current', modelOptionId: direct.id, backendType: 'native_agent' })
  })

  it('falls back only within direct models and returns null when none exist', () => {
    expect(resolve({
      availableModels: [...externalModels, direct],
      selectedModel: externalModels[0]!.id,
      selectedBackendType: 'claude_code',
    })).toMatchObject({ source: 'fallback', modelOptionId: direct.id, backendType: 'native_agent' })
    expect(resolve({
      availableModels: externalModels,
      selectedModel: externalModels[0]!.id,
      selectedBackendType: 'claude_code',
    })).toBeNull()
  })

  it('retains an unavailable direct fallback without substituting an available external Agent', () => {
    const unavailableDirect = { ...direct, available: false }
    expect(resolve({
      availableModels: [...externalModels, unavailableDirect],
      selectedModel: 'missing',
      selectedBackendType: 'native_agent',
    })).toMatchObject({ source: 'fallback', modelOptionId: direct.id, backendType: 'native_agent', available: false })
  })
})

describe('skill Markdown body preservation', () => {
  const skill: SkillDraftProfile = {
    id: 'source-preserving-skill',
    name: 'Source preserving skill',
    description: 'Preserve the complete Markdown source.',
    source: 'User',
    input: 'Current task',
    output: 'Result',
    tools: [],
    scene: 'Editing',
    enabled: true,
    sourceKind: 'local',
  }

  it.each([
    '',
    ' \r\n\t',
    'No trailing newline',
    '\r\n\r\n```python\r\n\t# Comment\r\n\r\n\tprint("value")\r\n```\r\n\r\n \t',
    '\n~~~unknown\n  untouched\n~~~\n\n',
  ])('keeps the exact supplied body through file generation and hydrated asset decoding: %j', (body) => {
    const draft = { ...skill, body }
    const asset = skillDraftProfileToFileAsset(draft, 'profile')
    const hydrated = { ...asset, metadata: { ...asset.metadata, body } }
    expect(buildSkillBodyFileContent(draft)).toBe(body)
    expect(asset.metadata).not.toHaveProperty('body')
    expect(skillAssetToDraftProfile(hydrated).body).toBe(body)
    expect(normalizeSkillDraftProfile(draft)?.body).toBe(body)
    expect(normalizeSkillDraftProfile({ asset: hydrated })?.body).toBe(body)
  })

  it('keeps an explicitly cleared body instead of restoring the original asset body', () => {
    const asset = { ...skillDraftProfileToFileAsset(skill, 'profile'), metadata: { body: '# Original\n' } }
    expect(normalizeSkillDraftProfile({ asset, body: '' })?.body).toBe('')
  })

  it('generates the existing fallback only when there is no supplied body', () => {
    const fallback = `# ${skill.name}\n${skill.description}\n`
    expect(buildSkillBodyFileContent(skill)).toBe(fallback)
    expect(skillDraftProfileToFileAsset(skill, 'profile').metadata).not.toHaveProperty('body')
    expect(skillAssetToDraftProfile({ ...skillDraftProfileToFileAsset(skill, 'profile'), metadata: {} }).body).toBeUndefined()
  })

  it('continues normalizing metadata labels without normalizing the Markdown body', () => {
    const body = '\r\n  Raw body  \r\n'
    expect(normalizeSkillDraftProfile({ ...skill, name: '  Edited name  ', description: '  Description  ', body })).toMatchObject({
      name: 'Edited name',
      description: 'Description',
      body,
    })
  })
})
