// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, realtimeModel, supportsRealtimeEndpoint } from '@shared/providers/capabilities/realtimeVoice'
import { localLiveProfile, localRealtimeUrl } from '@shared/contracts/localLiveVoice'
import { SEED_AUDIO_MODEL } from '@shared/contracts/modalityRouting'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  classifyModalityEndpoint, classifyModalityModelCapabilities, classifyVoiceChannelEndpoint,
  isGeminiTranscribe1Model, isHunyuan3dModel, isNonChatGeminiCatalogModelId, supportsVertexTranscribe1, type ModalityCapabilityKind,
} from '@shared/contracts/modalityRouting'
import { isChatCatalogModel, type DirectoryCapability, type DirectoryOrigin } from '@shared/providers/modelDirectory'
import { isAutomaticModalityPreset } from '@shared/providers/modelDefaults'
import { isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import { isRetiringKimiModel } from '@shared/providers/capabilities/moonshotai'
import { isLegacyKimiCodeModel, subscriptionRoute } from '@shared/providers/subscriptionPresets'
import { officialDualProtocolEndpoints } from '@shared/providers/openaiProtocol'
import { isOfficialMetaEndpoint, isRetiredMetaModel } from '@shared/providers/capabilities/meta'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { isOfficialArkEndpoint } from '@shared/providers/capabilities/volcengine'
import { isRetiringModel, type ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { isOfficialAnthropicMessagesBaseUrl, OFFICIAL_API_PROVIDER_PRESETS, resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'
import { parseModelShutdownDate } from './official-provider-model-catalog'
import { buildCuratedBaselineForChannel, catalogOperation, filterCapabilitiesForChannel } from './directory-modalities'
import type { ProviderModelCatalogSource } from './provider-model-catalog'

// https://cloud.tencent.com/announce/detail/2607 — TokenHub's schedule is independent of Moonshot's.
const tokenHubKimiShutdown = '2027-01-07'
const tokenHubKimiCutoff = Date.parse(tokenHubKimiShutdown + 'T00:00:00+08:00')
const tokenHubKimiIds = new Set(['kimi-k2.6', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed'])

// https://www.kimi.com/code/docs/kimi-code/models.html
const kimiCodeShutdown = '2027-01-12'
const kimiCodeCutoff = Date.parse(kimiCodeShutdown + 'T20:00:00+08:00')

export function kimiChannelRetirement(provider: string, { config, error }: ProviderModelCatalogSource, id: string, now: number) {
  if (error || config.oauthConfigured || config.adapterIdentity || config.capabilityRoute?.protocolAdapterId) return
  if (isLegacyKimiCodeModel(id) && subscriptionRoute(provider, config.baseUrl)?.id === 'kimi_code') {
    return { shutdownDate: kimiCodeShutdown, lifecycle: now >= kimiCodeCutoff ? 'retired' : 'deprecated' } as const
  }
  if (!tokenHubKimiIds.has(id)
    || (!config.baseUrl?.trim() && provider !== 'tencent_hunyuan') || !isOfficialHunyuanEndpoint(config.baseUrl)) return
  return { shutdownDate: tokenHubKimiShutdown, lifecycle: now >= tokenHubKimiCutoff ? 'retired' : 'deprecated' } as const
}

export function sourceKey(provider: string, { config }: ProviderModelCatalogSource) {
  const route = config.capabilityRoute
  return createHash('sha256').update(JSON.stringify([
    provider, config.baseUrl ?? '', config.credentialIdentity ?? '', config.apiKey ?? '',
    config.oauthConfigured === true, config.clientVersion ?? '', config.productRoute ?? '',
    ...(config.messagesCatalog ? ['anthropic-messages'] : []),
    ...(config.googleCatalog ? ['google-generate-content'] : []),
    ...(config.ollamaCatalog ? ['ollama-tags'] : []),
    ...(route ? [route.baseUrl, route.openaiProtocol, route.protocolAdapterId, Object.entries(route.modelProtocols ?? {}).sort()] : []),
    ...(config.adapterIdentity ? [config.adapterIdentity] : []),
  ])).digest('hex')
}

// Renderer-visible source labels are opaque and rotate on restart. Never publish
// the persistent digest of endpoint and credential material, even to the settings page.
const displaySalt = randomBytes(32)
export function displayScope(key: string) {
  return createHmac('sha256', displaySalt).update(key).digest('hex')
}

export function channelFeatures(provider: string, baseUrl?: string) {
  const voice = classifyVoiceChannelEndpoint(provider, baseUrl)
  const media = classifyModalityEndpoint(provider, baseUrl)
  const vertex = provider === 'google-vertex'
  const custom = !OFFICIAL_API_PROVIDER_PRESETS.some(item => item.id === provider)
    && provider !== 'openai-codex' && !provider.startsWith('plugin:')
  const supportsImageGeneration = !vertex && provider !== 'deepseek' && media.supportsImageGeneration
  return {
    isRelay: isSpeechChannel(provider) ? !voice.supportsTextToSpeech : isRealtimeChannel(provider) ? !voice.supportsLiveVoice : voice.protocol === 'openai_compatible_relay' || (!vertex && provider !== 'deepseek' && media.protocol === 'openai_compatible_relay'),
    supportsImageGeneration, supportsImageEdit: supportsImageGeneration && media.supportsImageEdit,
    supportsSpeechToText: voice.supportsSpeechToText, supportsStreamingStt: voice.supportsStreamingStt,
    supportsTextToSpeech: voice.supportsTextToSpeech, supportsLiveVoice: voice.supportsLiveVoice,
    supportsModel3dGeneration: provider === 'tencent_hunyuan' && isOfficialHunyuanEndpoint(baseUrl),
    // Protocol support is only a prerequisite. A callable video model is resolved separately.
    supportsVideoGeneration: provider === 'meta_muse' ? media.protocol === 'meta_official'
      : provider === 'volcengine' ? isOfficialArkEndpoint(baseUrl)
      : vertex ? voice.protocol === 'google_vertex_native'
        : provider === 'google' ? voice.protocol === 'google_native'
          : Boolean(media.openAiBaseUrl && (provider === 'openai' || custom || isLoopbackProviderEndpoint(baseUrl))),
  }
}

const mediaKinds = ['tts', 'stt', 'video', 'model3d', 'image', 'live'] as const
function mediaKind(value: DirectoryCapability): value is ModalityCapabilityKind {
  return mediaKinds.some(kind => kind === value)
}

/** Keep the scope of each assertion. A rotating pool may advertise only its common guarantees. */
export function describeSource(provider: string, source: ProviderModelCatalogSource, entries: readonly ProviderCatalogModel[],
  updatedAt: number | null, stale: boolean, reason?: string, now = Date.now()) {
  const { config } = source
  const scope = displayScope(sourceKey(provider, source))
  const flags = channelFeatures(provider, config.baseUrl)
  const canSupplyMedia = !config.oauthConfigured && !config.capabilityRoute?.protocolAdapterId &&
    (flags.isRelay || flags.supportsTextToSpeech || flags.supportsLiveVoice || flags.supportsVideoGeneration || flags.supportsModel3dGeneration || provider.startsWith('api_') || ['google', 'google-vertex', 'openai', 'deepseek'].includes(provider))
  const reference = config.includeModalities && canSupplyMedia && (provider !== 'tencent_hunyuan' || !config.adapterIdentity && flags.supportsModel3dGeneration)
    ? buildCuratedBaselineForChannel(provider, flags.isRelay).filter(item =>
      !isRealtimeChannel(provider) || !config.adapterIdentity && (item.capabilities.includes('image')
        ? flags.supportsImageGeneration : supportsRealtimeEndpoint(provider, item.id, config.baseUrl))) : []
  const baseline = new Map(reference.map(item => [item.id, item]))
  const rows = new Map(entries.map(item => [item.id, item]))
  const retainedIds = new Set([
    source.defaultModel,
    ...(source.modelAllowlist ?? []),
    ...(source.modelPolicy?.selection?.pinned ?? []),
  ].filter((id): id is string => Boolean(id)))
  for (const item of reference) {
    if (rows.has(item.id)) continue
    if (
      provider === 'google-vertex'
      && rows.has(`google/${item.id}`)
      && !retainedIds.has(item.id)
      && !isAutomaticModalityPreset(provider, item.id)
      && !item.capabilities.includes('video')
      && !item.capabilities.includes('live')
    ) continue
    rows.set(item.id, {
      provider, id: item.id, displayName: item.label, supportsThinking: false, capabilities: [],
      catalogSource: 'official_reference',
    })
  }
  const direct = !config.oauthConfigured && !config.adapterIdentity && !config.capabilityRoute?.protocolAdapterId
  const openai = direct && provider === 'openai' && resolveOfficialOpenAIEndpoint(config.baseUrl) !== undefined
  const ark = direct && provider === 'volcengine' && isOfficialArkEndpoint(config.baseUrl)
  if (ark && config.includeModalities && !rows.has(SEED_AUDIO_MODEL)) {
    rows.set(SEED_AUDIO_MODEL, { provider, id: SEED_AUDIO_MODEL, displayName: 'Seed Audio 1.5', supportsThinking: false,
      capabilities: ['audio'], catalogSource: 'official_reference' })
  }
  const hy = direct && provider === 'tencent_hunyuan' && isOfficialHunyuanEndpoint(config.baseUrl)
  const kimi = direct && provider === 'moonshotai' && officialDualProtocolEndpoints(provider, config.baseUrl)
  const meta = provider === 'meta_muse' && isOfficialMetaEndpoint(config.baseUrl)
  // The native catalogs omit Contributor and third-party TokenHub IDs. Keep saved choices visible.
  for (const id of [...(source.modelAllowlist ?? []), ...(source.modelPolicy?.selection?.pinned ?? []), source.defaultModel]) {
    if (id && !rows.has(id) && (meta && isRetiredMetaModel(id) || kimiChannelRetirement(provider, source, id, now))) {
      rows.set(id, { id, provider, displayName: id, supportsThinking: false })
    }
  }
  const claude = direct && provider === 'anthropic' && isOfficialAnthropicMessagesBaseUrl(config.baseUrl)
  const result: ProviderCatalogModel[] = []
  const excludeTranscribe = provider === 'google-vertex' && !supportsVertexTranscribe1(config.baseUrl)
  for (const model of rows.values()) {
    const { id, inputModalities, outputModalities, supportedGenerationMethods } = model
    if (excludeTranscribe && isGeminiTranscribe1Model(id)) continue
    const explicit = model.capabilities
    const types = new Set<DirectoryCapability>(explicit)
    const outputs = outputModalities?.map(kind => kind.toLowerCase())
    const declared: Partial<Record<DirectoryCapability, boolean>> = {}
    if (!config.adapterIdentity) {
      const hint = catalogOperation(model.catalogHints?.type)
      if (hint && !explicit && !model.declaredOperations && !supportedGenerationMethods?.length) declared[hint] = true
      for (const method of supportedGenerationMethods ?? []) {
        const kind = catalogOperation(method)
        if (kind) declared[kind] = true
      }
      Object.assign(declared, model.declaredOperations)
    }
    if (direct && flags.supportsLiveVoice && localRealtimeUrl(config.baseUrl) && !explicit && !model.declaredOperations
      && !outputs?.length && !supportedGenerationMethods?.length && localLiveProfile(id, undefined, inputModalities).suggested) declared.live ??= true
    if (declared['image-edit']) declared.image ??= true
    const declaredMedia = Object.entries(declared).some(([kind, supported]) => supported && kind !== 'chat')
    const generatesText = supportedGenerationMethods?.includes('generateContent') && outputs?.includes('text')
    if (declared.chat || !explicit && (!declaredMedia || generatesText) && isChatCatalogModel(model)
      && (outputs ? outputs.includes('text') : !isNonChatGeminiCatalogModelId(id))) types.add('chat')
    const media = new Set<ModalityCapabilityKind>(baseline.get(id)?.capabilities)
    if (!config.adapterIdentity) {
      for (const kind of classifyModalityModelCapabilities({ id, inputModalities, outputModalities, supportedGenerationMethods, declared,
        isRelay: flags.isRelay, providerHint: provider })) media.add(kind)
    }
    for (const kind of types) if (mediaKind(kind)) { media.add(kind); types.delete(kind) }
    types.delete('image-edit')
    types.delete('stt-stream')
    if (declared.live && localRealtimeUrl(config.baseUrl)) media.add('live')
    if (canSupplyMedia) {
      for (const kind of filterCapabilitiesForChannel(provider, [...media], id, flags)) types.add(kind)
      if (types.has('image') && declared.image !== false && flags.supportsImageEdit && (declared['image-edit'] || baseline.has(id) || explicit?.includes('image-edit')
        || inputModalities?.includes('image') || supportedGenerationMethods?.includes('editImage'))) types.add('image-edit')
      if (flags.supportsStreamingStt && types.has('stt') && declared.stt !== false && /transcribe-live|realtime/iu.test(id)) types.add('stt-stream')
    }
    for (const kind of types) if (declared[kind] === false) types.delete(kind)
    if (outputs?.length && !outputs.includes('text') && !config.adapterIdentity) types.delete('chat')
    // Transcription output is text, even when the model cannot take a chat turn.
    if ((provider === 'google-vertex' || provider === 'google') && isGeminiTranscribe1Model(id)) types.delete('chat')
    if (isSpeechChannel(provider) && speechServices[provider].some(item => item.id === id)) {
      types.delete('chat')
      if (!direct) { types.delete('tts'); types.delete('stt') }
    }
    if (realtimeModel(provider, id)) {
      types.delete('chat')
      if (!direct || !isRealtimeChannel(provider) || !supportsRealtimeEndpoint(provider, id, config.baseUrl)) types.delete('live')
    }
    if (types.has('chat') && inputModalities?.includes('image')) types.add('vision')
    if (model.supportsThinking) types.add('reasoning')
    if (types.has('chat') && !explicit) {
      if (model.catalogHints?.tool_call) types.add('tools')
      if (model.catalogHints?.structured_output) types.add('structured')
    }
    const tool = model.structuredToolsCapability
    if (tool?.structuredToolsAvailability === 'available') types.add('tools')
    if (tool?.structuredToolsAvailability === 'unavailable') types.delete('tools')
    const protocols = config.capabilityRoute?.modelProtocols
    const protocol = (protocols && Object.hasOwn(protocols, id) ? protocols[id] : undefined)
      ?? config.capabilityRoute?.openaiProtocol ?? config.productRoute ?? provider
    // Re-evaluate cached dates on each read, even when model discovery is offline.
    const retirement = kimiChannelRetirement(provider, source, id, now)
    const lifecycle = retirement?.lifecycle ?? (meta && isRetiredMetaModel(id) ? 'retired'
      : kimi && isRetiringKimiModel(id) ? 'deprecated' : claude || hy ? model.lifecycle : undefined)
    const shutdownDate = retirement?.shutdownDate ?? (openai || lifecycle === 'deprecated' || lifecycle === 'retired'
      ? parseModelShutdownDate(model.shutdownDate) : undefined)
    // Claude may revise an overdue retirement. Only its lifecycle confirms retirement.
    const expired = lifecycle === 'retired' || (openai && shutdownDate && Date.parse(shutdownDate) <= now)
    const status = expired ? 'removed' : stale ? 'stale' : 'current'
    // Endpoint support alone never makes a media-only ID a chat model.
    if (!declared.chat && !outputs?.includes('text') && !explicit?.includes('chat') && (types.has('video') || types.has('live')
      || types.has('tts') || types.has('stt') && /transcribe|whisper|asr/iu.test(id))) types.delete('chat')
    if (provider === 'volcengine' && id === SEED_AUDIO_MODEL) {
      types.clear()
      if (ark) types.add('audio')
    }
    if (isHunyuan3dModel(provider, id)) {
      types.clear()
      if (hy) types.add('model3d')
    }
    const capabilities = expired ? [] : [...types]
    const evidence: DirectoryOrigin['evidence'] = config.adapterIdentity ? 'declaration' : model.catalogSource ? 'reference'
      : inputModalities || outputModalities || supportedGenerationMethods || model.declaredOperations || explicit?.length ? 'metadata' : 'inferred'
    const origins: DirectoryOrigin[] = [{ scope, status, updatedAt, protocol, capabilities, evidence,
      ...(reason ? { reason } : {}), ...(model.modelVersion && { version: model.modelVersion }) }]
    if (tool?.observedAt && tool.structuredToolsAvailability === 'available') {
      origins.push({ scope, status, updatedAt: tool.observedAt, protocol, capabilities: ['tools'], evidence: 'observation' })
    }
    result.push({ ...model, shutdownDate, lifecycle, arkWebSearch: ark ? model.arkWebSearch : undefined,
      anthropicTools: claude ? model.anthropicTools : undefined,
      capabilities, origins, availability: status,
      ...((baseline.has(id) || config.ollamaCatalog && types.has('chat'))
        && !expired && !isRetiringModel({ lifecycle, shutdownDate }) && { catalogDefaultEnabled: true }) })
  }
  return result
}

export function mergeDirectoryRows(target: Map<string, ProviderCatalogModel>, rows: ProviderCatalogModel[]) {
  for (const entry of rows) {
    const previous = target.get(entry.id)
    if (!previous) { target.set(entry.id, entry); continue }
    const current = previous.availability !== 'current' && entry.availability === 'current' ? entry : previous
    const common = previous.availability === 'removed' || entry.availability === 'removed' ? []
      : previous.capabilities?.filter(kind => entry.capabilities?.includes(kind)) ?? []
    const merged = { ...current, capabilities: common, origins: [...previous.origins ?? [], ...entry.origins ?? []] }
    if (previous.availability === 'stale' || entry.availability === 'stale') merged.availability = 'stale'
    if (previous.ollamaCloud || entry.ollamaCloud) merged.ollamaCloud = true
    // Never project one identity's limits or observations over the rest of a pool.
    if (previous.availability === 'removed' || entry.availability === 'removed') merged.availability = 'removed'
    if (previous.contextWindow !== entry.contextWindow) {
      delete merged.contextWindow
      delete merged.contextWindowOptions
      delete merged.advertisedContextWindow
      delete merged.autoCompactTriggerTokens
      merged.contextWindowStatus = 'unknown'
    }
    if (previous.shutdownDate !== entry.shutdownDate) delete merged.shutdownDate
    if (previous.lifecycle !== entry.lifecycle) {
      if (previous.lifecycle === 'deprecated' || entry.lifecycle === 'deprecated') merged.lifecycle = 'deprecated'
      else delete merged.lifecycle
    }
    const commonSupport = (a?: boolean, b?: boolean) => a === false || b === false ? false : a && b
    merged.arkWebSearch = commonSupport(previous.arkWebSearch, entry.arkWebSearch)
    merged.codexReasoningEffortUpdates = commonSupport(previous.codexReasoningEffortUpdates, entry.codexReasoningEffortUpdates)
    if (previous.anthropicTools || entry.anthropicTools) {
      merged.anthropicTools = {
        webSearch: commonSupport(previous.anthropicTools?.webSearch, entry.anthropicTools?.webSearch),
        asyncTools: commonSupport(previous.anthropicTools?.asyncTools, entry.anthropicTools?.asyncTools),
      }
    }
    merged.supportsThinking = previous.supportsThinking && entry.supportsThinking
    if (previous.inputModalities || entry.inputModalities) {
      merged.inputModalities = previous.inputModalities?.filter(kind => entry.inputModalities?.includes(kind))
    }
    if (previous.outputModalities || entry.outputModalities) {
      merged.outputModalities = previous.outputModalities?.filter(kind => entry.outputModalities?.includes(kind))
    }
    if (previous.maxOutputTokens !== entry.maxOutputTokens) delete merged.maxOutputTokens
    for (const field of ['productLine', 'baseModelId', 'modelVersion', 'releaseDate'] as const) {
      if (previous[field] !== entry[field]) delete merged[field]
    }
    if (JSON.stringify(previous.catalogHints) !== JSON.stringify(entry.catalogHints)) delete merged.catalogHints
    if (JSON.stringify(previous.declaredOperations) !== JSON.stringify(entry.declaredOperations)) delete merged.declaredOperations
    if (previous.supportedGenerationMethods || entry.supportedGenerationMethods) {
      merged.supportedGenerationMethods = previous.supportedGenerationMethods?.filter(method => entry.supportedGenerationMethods?.includes(method))
    }
    const a = previous.reasoningCapability
    const b = entry.reasoningCapability
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      if (merged.provider === 'xai' && (a?.xaiAllowsOff !== undefined || b?.xaiAllowsOff !== undefined)) {
        // Intersect declared efforts across credentials. A missing declaration cannot grant "none".
        const supportedTiers = a && b ? a.supportedTiers.filter(tier => b.supportedTiers.includes(tier))
          : a?.supportedTiers ?? b?.supportedTiers ?? []
        merged.reasoningCapability = {
          source: 'provider_metadata', supportedTiers, xaiAllowsOff: a?.xaiAllowsOff === true && b?.xaiAllowsOff === true,
        }
        merged.supportsThinking = supportedTiers.length > 0
        merged.declaredThinking = merged.supportsThinking
      } else {
        // Losing an explicit negative would re-enable family defaults when keys rotate.
        const disabled = (merged.provider === 'google' || merged.provider === 'volcengine') && [previous, entry].find(
          row => row.declaredThinking === false && row.reasoningCapability?.supportedTiers.length === 0,
        )
        if (disabled) {
          merged.declaredThinking = false
          merged.reasoningCapability = disabled.reasoningCapability
        } else {
          delete merged.reasoningCapability
        }
        merged.supportsThinking = false
      }
    }
    if (JSON.stringify(previous.structuredToolsCapability) !== JSON.stringify(entry.structuredToolsCapability)) delete merged.structuredToolsCapability
    target.set(entry.id, merged)
  }
}
