// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechPreset, speechServices } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, supportsRealtimeEndpoint } from '@shared/providers/capabilities/realtimeVoice'
import { resolveModel3dRoute } from '../tools/model3d-generation/model3d-routing'
import { normalizeModel3dExecution, supportsLiveModelForChannel } from '@shared/contracts/modalityRouting'
import {
  DEFAULT_DEEPSEEK_STT_MODEL, DEFAULT_DEEPSEEK_TTS_MODEL, DEFAULT_GOOGLE_STT_MODEL, DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_OPENAI_STT_MODEL, DEFAULT_OPENAI_TTS_MODEL, isLocalLiveChannelId, resolveSpeechToTextExecutionPreference, resolveTextToSpeechExecutionPreference,
} from '@shared/contracts/voiceRouting'
import { capabilityPlan, type AuxiliaryTarget, type CapabilityScope, type AuxiliarySnapshot } from '@shared/providers/auxiliaryRouting'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import type { AppConfig } from '../config/config-store'
import { localLiveTarget } from '../config/local-live-channel'
import { createHash } from 'node:crypto'
import type { DirectoryItem, DirectoryCapability } from '@shared/providers/modelDirectory'
import { providerAdmission } from '../providers/catalog/model-admission'
import { readModelDirectory } from '../providers/catalog/model-directory'
import { buildProviderModelSources } from '../providers/catalog/provider-model-catalog-sources'
import { resolveImageRoute } from '../tools/image-generation/runtime-image-generation-service'
import { isLocalModalityEndpoint } from '../tools/modality-provider-credentials'
import { resolveVideoRoute } from '../tools/video-generation/runtime-video-generation-service'
import { buildOrderedVoiceChannelCandidates, inspectConfiguredVoiceChannel } from '../voice/runtime-voice-service'
import { modalityProviderCandidates, pluginModalityIssue } from './extension-modality-provider'
import { modelPurposes } from './model-purposes'
import { getExtensionManager } from './extension-manager-instance'

type Destination = { provider?: string; model?: string; reason?: string }
const modalities = {
  'image.generate': 'image', 'image.edit': 'image', 'video.generate': 'video', 'model3d.generate': 'model3d', 'speech.synthesize': 'tts', 'speech.transcribe': 'stt',
} as const

export function voiceDestination(config: AppConfig, kind: 'tts' | 'stt', target?: AuxiliaryTarget, activeApiProvider?: string): Destination {
  const tts = kind === 'tts'
  const setting = tts ? config.voiceSettings?.textToSpeech : config.voiceSettings?.speechToText
  const execution = tts ? resolveTextToSpeechExecutionPreference(setting?.execution) : resolveSpeechToTextExecutionPreference(setting?.execution)
  if (execution === 'off') return { reason: 'disabled' }
  const preferred = execution === 'auto' ? undefined : setting?.channelId
  const candidates = target ? [target.provider] : buildOrderedVoiceChannelCandidates({ execution, preferredChannelId: preferred, activeApiProvider })
  const auto = execution === 'auto' && !target
  let failure: Destination | undefined
  for (const provider of candidates) {
    const plugin = provider.startsWith('plugin:')
    if (!plugin && !inspectConfiguredVoiceChannel(provider, config)?.endpoint[tts ? 'supportsTextToSpeech' : 'supportsSpeechToText']) continue
    const google = provider === 'google' || provider === 'google-vertex'
    const preset = isSpeechChannel(provider) ? speechPreset(provider, kind, auto ? undefined : config.voiceSettings?.textToSpeech)!
      : provider === 'deepseek' ? tts ? DEFAULT_DEEPSEEK_TTS_MODEL : DEFAULT_DEEPSEEK_STT_MODEL
      : google ? tts ? DEFAULT_GOOGLE_TTS_MODEL : DEFAULT_GOOGLE_STT_MODEL
        : tts ? DEFAULT_OPENAI_TTS_MODEL : DEFAULT_OPENAI_STT_MODEL
    const settings = config.providers[provider]
    const admission = settings && providerAdmission(provider, settings)
    const model = target?.modelId ?? (plugin ? setting?.openaiModel : auto ? admission?.resolve(kind, preset) ?? preset
      : provider === 'deepseek' || isSpeechChannel(provider) ? preset : (google ? setting?.googleModel : setting?.openaiModel) ?? preset)
    const policy = admission?.decide(model ?? '', kind)
    const reason = plugin ? pluginModalityIssue(kind, provider, model, tts ? [] : ['media'])
      : isSpeechChannel(provider) && !speechServices[provider].some(row => row.id === model && row.kind === kind) ? 'missing_model'
      : provider === 'deepseek' && model !== preset ? 'missing_model'
        : policy?.reason ?? (auto && !policy?.automatic ? 'manual_only' : undefined)
    if (!reason || !auto) return { provider, model, reason }
    failure ??= { provider, model, reason }
  }
  return failure ?? { reason: 'missing_channel' }
}

export function modalityDestination(config: AppConfig, capability: string, target?: AuxiliaryTarget, mediaTypes?: string[]): Destination {
  // Discovery has no files yet. Only an explicit empty list describes a text-only invocation.
  const types = mediaTypes ?? []
  if (capability === 'speech.live') {
    if (config.voiceSettings?.live?.execution === 'off') return { reason: 'disabled' }
    if (target && isLocalLiveChannelId(target.provider)) {
      const channel = inspectConfiguredVoiceChannel(target.provider, config)
      const route = config.voiceSettings?.live?.localRoutes?.[target.provider]
      const local = channel?.endpoint.supportsLiveVoice && localLiveTarget(target.provider, channel.providerConfig, route, target.modelId)
      return local ? { provider: local.id, model: local.model } : { reason: 'missing_channel' }
    }
    if (!target || !supportsLiveModelForChannel(target.provider, target.modelId)
      || !['google', 'google-vertex', 'openai', 'meta_muse'].includes(target.provider) && !isRealtimeChannel(target.provider)) {
      return { reason: 'missing_channel' }
    }
    const endpoint = inspectConfiguredVoiceChannel(target.provider, config)?.endpoint
    if (!endpoint?.supportsLiveVoice || isRealtimeChannel(target.provider)
      && !supportsRealtimeEndpoint(target.provider, target.modelId, endpoint.baseUrl)) return { reason: 'missing_channel' }
    return { provider: target.provider, model: target.modelId }
  }
  if (capability === 'document.ocr') {
    return { provider: 'local', model: types.includes('application/pdf') ? 'ocrmypdf' : 'tesseract',
      reason: types.some(t => t !== 'application/pdf' && !t.startsWith('image/')) ? 'unsupported_input' : undefined }
  }
  if (capability === 'speech.synthesize' || capability === 'speech.transcribe') {
    const tts = capability === 'speech.synthesize'
    if (types.length && (tts || types.length !== 1 || !types[0].startsWith('audio/'))) return { reason: 'unsupported_input' }
    return voiceDestination(config, tts ? 'tts' : 'stt', target)
  }
  if (capability === 'video.generate') {
    if (types.some(t => !t.startsWith('image/') && t !== 'video/mp4' && t !== 'video/quicktime')) return { reason: 'unsupported_input' }
    const route = resolveVideoRoute(config, { channelId: target?.provider, model: target?.modelId },
      mediaTypes?.map((type, index) => (type.startsWith('video/') ? 'referenceVideo' : 'reference') + index), false, 'binding')
    if (types.some(type => type.startsWith('video/')) && (!route.channelId || !isLocalModalityRoute(config, route.channelId))) {
      return { reason: 'unsupported_input' }
    }
    return { provider: route.channelId, model: route.model, reason: route.reason }
  }
  if (types.some(type => !type.startsWith('image/'))) return { reason: 'unsupported_input' }
  if (capability === 'model3d.generate') {
    if (types.length > 1) return { reason: 'unsupported_input' }
    const route = resolveModel3dRoute(config, { channelId: target?.provider, model: target?.modelId },
      mediaTypes?.map(() => 'sourceImage'), false, 'binding')
    return { provider: route.channelId, model: route.model, reason: route.reason }
  }
  if (capability === 'image.generate' || capability === 'image.edit') {
    if (config.imageGenerationSettings?.execution === 'off') return { reason: 'disabled' }
    const edit = capability === 'image.edit'
    if (!edit && types.length) return { reason: 'unsupported_input' }
    const route = resolveImageRoute(target ? boundModalityConfig(config, capability, target.provider, target.modelId) : config,
      edit, undefined, mediaTypes?.map((_, index) => 'reference' + index))
    if (target && route.provider !== target.provider) return { reason: 'missing_channel' }
    return route
  }
  return { reason: 'unsupported_capability' }
}

export function isLocalModalityRoute(config: AppConfig, provider: string) {
  const channel = config.providers[provider]
  if (!channel?.localRuntime || channel.protocolAdapterId || channel.authType === 'oauth') return false
  const sources = buildProviderModelSources(provider, channel)
  return sources.length > 0 && sources.every(source => !source.error && isLocalModalityEndpoint(source.config.baseUrl))
}

export function modalityRoute(config: AppConfig, input: CapabilityScope & { localOnly?: boolean; mediaTypes?: string[] }) {
  const plan = capabilityPlan(storedAuxiliarySettings(config.auxiliaryRouting), input, undefined, input.localOnly)
  const { provider, model, reason } = modalityDestination(config, input.capability, plan.targets[0], input.mediaTypes)
  const remote = plan.localOnly && input.capability !== 'document.ocr' && provider && !isLocalModalityRoute(config, provider)
  return { source: plan.source, localOnly: plan.localOnly, provider, model, reason: plan.reason ?? reason ?? (remote ? 'local_only' : undefined) }
}


/** A resolved background destination cannot fall back to another channel inside an executor. */
export function boundModalityConfig(config: AppConfig, capability: string, provider: string, model?: string): AppConfig {
  const providers = config.providers[provider] ? { [provider]: config.providers[provider] } : {}
  const execution = provider === 'google-vertex' ? 'google' : provider
  const selected = { execution, channelId: provider, openaiModel: model, googleModel: model, ...(provider === 'minimax' && { minimaxModel: model }) }
  if (capability.startsWith('image.')) return { ...config, providers, imageGenerationSettings: {
    ...config.imageGenerationSettings, execution, channelId: provider,
    ...(provider === 'qwen' ? { qwenModel: model } : provider === 'meta_muse' ? { metaModel: model }
      : provider === 'google' ? { googleModel: model } : { openaiModel: model }),
  } }
  if (capability === 'model3d.generate') {
    const mode = normalizeModel3dExecution(provider)
    if (!mode || mode === 'off' || mode === 'auto') throw new Error('missing_channel')
    return { ...config, providers, model3dGenerationSettings: { execution: mode, channelId: provider, ...(model && { model }) } }
  }
  if (capability === 'video.generate') return { ...config, providers,
    videoGenerationSettings: { ...config.videoGenerationSettings, execution, channelId: provider, model } }
  const key = capability === 'speech.synthesize' ? 'textToSpeech' : 'speechToText'
  return { ...config, providers, voiceSettings: { ...config.voiceSettings, [key]: { ...config.voiceSettings?.[key], ...selected } } }
}

export function pluginDirectoryItems(): DirectoryItem[] {
  const rows = new Map<string, DirectoryItem>()
  const owners = new Map(getExtensionManager().readWorkbenchInstallations().map(owner => [owner.id, owner]))
  for (const kind of ['image', 'video', 'model3d', 'tts', 'stt'] as const) {
    for (const { channelId, installationId, provider } of modalityProviderCandidates(kind)) {
      for (const model of provider.models ?? []) {
        if (model.modalities && !model.modalities.includes(kind)) continue
        if (pluginModalityIssue(kind, channelId, model.id)) continue
        const owner = owners.get(installationId)
        if (!owner?.enabled || !owner.installed) continue
        const identity = createHash('sha256').update(JSON.stringify([installationId, owner.lineage, owner.generation,
          owner.contentDigest, provider.id, model.id])).digest('hex')
        const capabilities = new Set<DirectoryCapability>(rows.get(identity)?.capabilities)
        capabilities.add(kind)
        if (kind === 'image' && provider.capabilities?.imageReferences &&
          !pluginModalityIssue('image', channelId, model.id, ['reference'])) capabilities.add('image-edit')
        rows.set(identity, { identity, provider: channelId, model: model.id, label: model.label, source: 'plugin',
          available: true, visible: true, automatic: false, capabilities: [...capabilities] })
      }
    }
  }
  return [...rows.values()]
}

/** Local inspection only. Dynamic overrides use the same typed channel/model tuple as execution. */
export function modalitySnapshot(config: AppConfig): AuxiliarySnapshot['modalities'] {
  const result: NonNullable<AuxiliarySnapshot['modalities']> = {}
  const consumers = getExtensionManager().readWorkbenchInstallations().filter(item => item.installed)
  const cache = new Map<string, boolean>()
  const local = (provider: string) => {
    if (!cache.has(provider)) cache.set(provider, isLocalModalityRoute(config, provider))
    return cache.get(provider)!
  }
  const directory = readModelDirectory(config)
  for (const [capability, kind] of Object.entries(modalities)) {
    const candidates: (AuxiliaryTarget & { local: boolean })[] = []
    const add = (provider: string, modelId?: string) => {
      if (modelId && !candidates.some(row => row.provider === provider && row.modelId === modelId)) {
        candidates.push({ provider, modelId, local: local(provider) })
      }
    }
    const current = modalityDestination(config, capability)
    if (current.provider && !current.reason) add(current.provider, current.model)
    const needed = capability === 'image.edit' ? 'image-edit' : kind
    for (const entry of directory) {
      if (!entry.visible || !entry.capabilities.includes(needed)) continue
      const checked = modalityDestination(config, capability, { provider: entry.provider, modelId: entry.model })
      if (!checked.reason && checked.provider === entry.provider) add(entry.provider, entry.model)
    }
    const installations = consumers.flatMap(({ manifest, id }) => manifest.contributes.apps.some(app => app.capabilities?.modalityV1?.includes(kind))
      ? [{ installationId: id, label: manifest.name }] : [])
    result[capability] = { ...current, local: !!current.provider && local(current.provider), candidates, installations }
  }
  for (const { installationId, label, capability, purposeId, required, localOnly } of modelPurposes(consumers)) {
    const eligible = directory.filter(item => item.available && (!localOnly || item.source === 'local')
      && required.every(kind => item.capabilities.includes(kind))).map(item => ({ provider: item.provider, modelId: item.model }))
    const row: NonNullable<NonNullable<AuxiliarySnapshot['modalities']>[string]> = result[capability] ??= { candidates: [] }
    row.installations ??= []
    if (!row.installations.some(entry => entry.installationId === installationId && !entry.purposeId)) {
      row.installations.push({ installationId, label: consumers.find(item => item.id === installationId)?.manifest.name ?? installationId })
    }
    row.installations.push({ installationId, purposeId, label, localOnly, eligible })
  }
  return result
}
