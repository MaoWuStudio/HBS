// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel } from '@shared/providers/capabilities/realtimeVoice'
import {
  isGeminiTranscribe1Model, supportsVertexTranscribe1,
  type DiscoveredModalityCatalogDto, type DiscoveredModalityChannelCatalogDto,
  type DiscoveredModalityModelDto, type ModalityCapabilityKind,
} from '@shared/contracts/modalityRouting'
import { isMetaResponsesModel, isOfficialMetaEndpoint } from '@shared/providers/capabilities/meta'
import { automaticModalityModels } from '@shared/providers/modelDefaults'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { localRealtimeUrl } from '@shared/contracts/localLiveVoice'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { channelFeatures } from './directory-projection'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { currentProviderModelCatalogService } from './provider-model-catalog'
import { providerAdmission } from './model-admission'
import { executableSources, readModelDirectory } from './model-directory'

const labels = new Map([
  ['minimax', 'MiniMax'], ['xiaomi_mimo', 'Xiaomi MiMo'],
  ['qwen', 'Qwen'], ['xai', 'xAI'], ['doubao_voice', '豆包语音'], ['google-vertex', 'Google Vertex AI'], ['google', 'Google Gemini'], ['deepseek', 'DeepSeek'], ['openai', 'OpenAI'], ['meta_muse', 'Meta Muse'],
])
const skip = new Set(['anthropic', 'openai-codex', 'claude_code', 'codex', 'grok_build'])

/** The settings page projects the same source snapshots as chat and background work.
 * Explicit refresh is the only trigger here. The desktop already owns normal refresh. */
export async function discoverModalityCatalog(options: {
  force?: boolean; configSnapshot?: AppConfig
} = {}): Promise<DiscoveredModalityCatalogDto> {
  const config = options.configSnapshot ?? loadConfig()
  const catalog = currentProviderModelCatalogService()
  const ids = new Set([...labels.keys(), ...Object.keys(config.providers)])
  const channels = await Promise.all([...ids].map(async (channelId): Promise<DiscoveredModalityChannelCatalogDto | null> => {
    if (skip.has(channelId)) return null
    const settings = config.providers[channelId]
    if (settings?.authType === 'oauth' || settings?.protocolAdapterId || settings?.localRuntimeUnavailable) return null
    const sources = settings ? buildProviderModelSources(channelId, settings) : []
    const pool = settings ? executableSources(channelId, settings, sources) : []
    const valid = pool.filter(source => !config.providerApiKeyStoreUnavailable || source.config.keyless)
    if (!valid.length && !labels.has(channelId)) return null
    if (options.force && catalog && valid.length) await catalog.read(channelId, sources, { force: true })
    const muse = channelId === 'meta_muse' && valid.find(source => isOfficialMetaEndpoint(source.config.baseUrl))
    const flags = channelFeatures(channelId, muse ? muse.config.baseUrl : valid[0]?.config.baseUrl)
    const disabled = settings?.modelPolicy?.disabled === true
    const excludeTranscribe = channelId === 'google-vertex' && !valid.some(s => supportsVertexTranscribe1(s.config.baseUrl))
    const presets = automaticModalityModels.get(channelId)
    const admission = settings && valid.length ? providerAdmission(channelId, settings) : undefined
    const automaticTargets = Object.fromEntries((presets ?? []).flatMap(([kind, preset]) => {
      if (!admission || excludeTranscribe && isGeminiTranscribe1Model(preset)) return []
      const target = admission.resolve(kind, preset)
      if (!admission.decide(target, kind).automatic) return []
      if (kind === 'live' && channelId === 'openai' && !admission.openAiCall(target).ready) return []
      return [[preset, target]]
    }))
    const models: DiscoveredModalityModelDto[] = []
    const metaResponsesModels: { id: string; label: string }[] = []
    if (valid.length && !disabled) {
      for (const item of readModelDirectory(config, channelId)) {
        if (!item.visible) continue
        if (channelId === 'meta_muse' && flags.supportsLiveVoice && item.available
          && item.capabilities.includes('chat') && isMetaResponsesModel(item.model)) {
          metaResponsesModels.push({ id: item.model, label: item.label })
        }
        const capabilities = item.capabilities.filter((kind): kind is ModalityCapabilityKind =>
          kind === 'stt' || kind === 'tts' || kind === 'live' || kind === 'image' || kind === 'video' || kind === 'model3d' || kind === 'audio')
        const inputs = capabilities.includes('live') && localRealtimeUrl(settings.baseUrl)
          ? admission?.inputModalities(item.model) ?? settings.localRuntime?.generationModels?.[item.model]?.inputModalities : undefined
        if (capabilities.length) models.push({ id: item.model, label: item.label, capabilities, ...(inputs && { inputModalities: inputs }) })
      }
    }
    const local = !!settings?.localRuntime && valid.length > 0 && valid.every(source => isLoopbackProviderEndpoint(source.config.baseUrl))
    if (settings?.localRuntime?.engine === 'generation') {
      const registered = settings.localRuntime.generationModels
      const has = (kind: ModalityCapabilityKind) => local && models.some(item => item.capabilities.includes(kind))
      return {
        channelId, local, displayName: settings.displayName?.trim() || channelId, providerFamily: 'openai',
        isRelay: false, generationOnly: true, governed: true, disabled, configured: local && !disabled,
        hasEnabledApiKey: local && !disabled && (!has('live') || valid.some(s => !s.config.keyless)),
        supportsImageGeneration: has('image'), supportsModel3dGeneration: has('model3d'),
        supportsVideoGeneration: has('video'), acceptsVideoModelId: has('video'), models: local ? models.map(item => {
          const localGeneration = registered && Object.hasOwn(registered, item.id) ? registered[item.id] : undefined
          return localGeneration ? { ...item, localGeneration,
            ...(settings.localRuntime?.managedPackage && { managedPackage: settings.localRuntime.managedPackage }) } : item
        }) : [],
        supportsSpeechToText: false, supportsStreamingStt: false, supportsTextToSpeech: false, supportsLiveVoice: has('live'),
      }
    }
    const providerFamily = isSpeechChannel(channelId) || isRealtimeChannel(channelId) ? channelId : channelId === 'meta_muse' ? 'meta_muse' : channelId === 'volcengine' ? 'volcengine' : channelId === 'google' || channelId === 'google-vertex' ? 'google'
      : channelId === 'deepseek' ? 'deepseek' : channelId === 'tencent_hunyuan' ? 'tencent_hunyuan' : 'openai'
    return {
      ...flags, channelId, local, providerFamily, governed: !!settings, disabled, models,
      ...(metaResponsesModels.length && { metaResponsesModels }),
      ...(presets && { automaticTargets, automaticDefaults: Object.values(automaticTargets) }),
      acceptsVideoModelId: valid.length > 0 && !disabled && flags.supportsVideoGeneration,
      supportsVideoGeneration: flags.supportsVideoGeneration && models.some(item => item.capabilities.includes('video')),
      supportsModel3dGeneration: flags.supportsModel3dGeneration && models.some(item => item.capabilities.includes('model3d')),
      displayName: settings?.displayName?.trim() || labels.get(channelId) || channelId,
      configured: !!settings && !disabled, hasEnabledApiKey: !disabled && valid.length > 0,
    }
  }))
  return { updatedAt: Date.now(), channels: channels.filter(item => item !== null) }
}
