// SPDX-License-Identifier: MPL-2.0
import { isRealtimeChannel, realtimePreset, supportsRealtimeEndpoint } from '@shared/providers/capabilities/realtimeVoice'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { generationScope } from '@shared/contracts/generationScopes'
import { localLiveTarget } from '../../config/local-live-channel'
import { liveProfile, liveRouteForModel, withLiveModelProviders } from '../../config/live-model-profiles'
import { readLocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { isLocalLiveChannelId, DEFAULT_GEMINI_API_LIVE_MODEL, DEFAULT_GOOGLE_LIVE_MODEL, DEFAULT_OPENAI_LIVE_MODEL,
  resolveLiveVoiceExecutionPreference, resolveSpeechToTextExecutionPreference, resolveTextToSpeechExecutionPreference } from '@shared/contracts/voiceRouting'
import { META_LIVE } from '@shared/providers/capabilities/meta'
import { CURATED_OPENAI_VIDEO_MODELS, curatedGoogleVideoModels, supportsLiveModelForChannel, supportsVideoModelForChannel, type AutomaticModalityModels } from '@shared/contracts/modalityRouting'
import { automaticModalityModels } from '@shared/providers/modelDefaults'
import { decideModel } from '@shared/providers/modelDirectory'
import { modelAccessPlan, type ModelPurpose } from './agent-model-access'
import type { DirectoryItem } from '@shared/providers/modelDirectory'
import { readModelDirectory } from './model-directory'
import type { AppConfig } from '../../config/config-store'
import { generationSettingsSnapshot } from '../../config/modality-settings'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { scopedGenerationConfig, sessionVideoArguments } from '../../persistence/session-generation'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { inheritSessionLiveVoiceExecution, inheritSessionSpeechToTextExecution, inheritSessionTextToSpeechExecution, scopedVoiceConfig } from '../../persistence/session-modality-preferences'
import { sessionVoiceRoute } from '@shared/contracts/sessionVoiceRoutes'
import { voiceDestination } from '../../extensions/background-modality-routing'
import { resolveImageRoute } from '../../tools/image-generation/runtime-image-generation-service'
import { resolveVideoRoute } from '../../tools/video-generation/video-routing'
import { resolveAudioRoute } from '../../tools/audio-generation/audio-routing'
import { resolveModel3dRoute } from '../../tools/model3d-generation/model3d-routing'
import { inspectConfiguredModalityChannel } from '../../tools/modality-provider-credentials'
import { inspectConfiguredVoiceChannel } from '../../voice/runtime-voice-service'
import { buildOrderedLiveChannels } from '../../voice/live-voice-session-service'
import { registeredGenerationTarget } from '../local/generation-models'
import { providerAdmission } from './model-admission'

export type ChatTarget = { provider: string; model?: string | undefined }
type Destination = { provider?: string | undefined; model?: string | undefined; reason?: string | undefined }
type Metadata = Readonly<Record<string, unknown>>

export function sessionModelScope(config: AppConfig, metadata: Metadata, active?: ChatTarget) {
  const profile = resolveSessionAgentProfile(metadata, config.agentProfiles ?? [])
  const settings = generationSettingsSnapshot(config)
  const scoped = scopedGenerationConfig(config, metadata, profile)
  const profiles = config.agentProfiles ?? []
  const voiceConfig = withLiveModelProviders(scopedVoiceConfig(config, metadata))
  const voice = voiceConfig.voiceSettings
  const channel = sessionModalityChannel(metadata, active?.provider, profile?.apiProvider)
  const stt = resolveSpeechToTextExecutionPreference(inheritSessionSpeechToTextExecution(metadata, profiles, voice?.speechToText?.execution), 'auto')
  const tts = resolveTextToSpeechExecutionPreference(inheritSessionTextToSpeechExecution(metadata, profiles, voice?.textToSpeech?.execution), 'auto')
  const live = resolveLiveVoiceExecutionPreference(inheritSessionLiveVoiceExecution(metadata, profiles, voice?.live?.execution), 'auto')
  scoped.voiceSettings = { ...voice, speechToText: { ...voice?.speechToText, execution: stt },
    textToSpeech: { ...voice?.textToSpeech, execution: tts }, live: { ...voice?.live, execution: live } }
  const chat = active ?? { provider: typeof metadata.apiProvider === 'string' ? metadata.apiProvider : profile?.apiProvider ?? '',
    model: typeof metadata.model === 'string' ? metadata.model : profile?.model }
  const routes = storedAuxiliarySettings(config.auxiliaryRouting)
  const installationId = typeof metadata.extensionInstallationId === 'string' ? metadata.extensionInstallationId : '@chat'
  const voiceOrder = buildOrderedLiveChannels({ execution: live, preferredChannelId: live === 'auto' ? undefined : voice?.live?.channelId,
    activeApiProvider: channel })
  const admissions = new Map<string, ReturnType<typeof providerAdmission>>()
  function admission(provider: string) {
    const entry = admissions.get(provider) ?? providerAdmission(provider, config.providers[provider]!)
    admissions.set(provider, entry)
    return entry
  }
  function liveReady(provider: string, model: string) {
    const endpoint = inspectConfiguredVoiceChannel(provider, voiceConfig)?.endpoint
    if (!endpoint?.supportsLiveVoice || !supportsLiveModelForChannel(provider, model)) return false
    if (isRealtimeChannel(provider)) return supportsRealtimeEndpoint(provider, model, endpoint.baseUrl)
    if (provider !== 'openai') return true
    return admission(provider).openAiCall(model, voice?.speechToText?.openaiModel).ready
  }

  function destination(purpose: ModelPurpose): Destination {
    switch (purpose) {
      case 'chat': return chat
      case 'image':
      case 'image-edit': return resolveImageRoute(scoped, purpose === 'image-edit', channel)
      case 'audio':
      case 'model3d':
      case 'video': {
        const route = purpose === 'audio' ? resolveAudioRoute(scoped) : purpose === 'video' ? resolveVideoRoute(scoped, sessionVideoArguments(scoped, channel)) : resolveModel3dRoute(scoped)
        return { provider: route.channelId, model: route.model, reason: route.reason }
      }
      case 'stt':
      case 'tts': return voiceDestination(scoped, purpose, undefined, channel)
      case 'live':
        for (const provider of voiceOrder) {
          if (!Object.hasOwn(voiceConfig.providers, provider)) continue
          if (isLocalLiveChannelId(provider)) {
            const target = localLiveTarget(provider, voiceConfig.providers[provider]!, liveRouteForModel(voice?.live, provider))
            if (target && liveReady(provider, target.model)) return { provider, model: target.model }
            continue
          }
          const view = admission(provider)
          const preset = isRealtimeChannel(provider) ? realtimePreset(provider)
            : provider === 'meta_muse' ? META_LIVE : provider === 'openai' ? DEFAULT_OPENAI_LIVE_MODEL
            : provider === 'google' && live === 'auto' ? DEFAULT_GEMINI_API_LIVE_MODEL : DEFAULT_GOOGLE_LIVE_MODEL
          const saved = isRealtimeChannel(provider) ? realtimePreset(provider, voice?.live)
            : provider === 'meta_muse' ? META_LIVE : provider === 'openai' ? voice?.live?.openaiModel : voice?.live?.googleModel
          const model = live === 'auto' ? view.resolve('live', preset)
            : provider === 'openai' ? view.fixedOpenAiCall(saved, voice?.live?.videoModel) : saved || preset
          const policy = view.decide(model, 'live')
          if (policy.available && (live !== 'auto' || policy.automatic) && liveReady(provider, model)) {
            return { provider, model }
          }
        }
        return { reason: 'missing_model' }
    }
  }

  function preference(purpose: ModelPurpose) {
    const plan = modelAccessPlan(routes, metadata, purpose, purpose === 'chat' && chat.model ? { provider: chat.provider, modelId: chat.model } : undefined)
    const kind = purpose === 'image-edit' ? 'image' : purpose
    const generation = kind === 'image' || kind === 'video' || kind === 'model3d' || kind === 'audio'
      ? generationScope(kind, settings, profile, metadata) : undefined
    const choice = generation?.session ?? (purpose === 'chat' ? chat : purpose === 'stt' ? stt : purpose === 'tts' ? tts : live)
    const voiceKey = purpose === 'stt' ? 'speechToText' : purpose === 'tts' ? 'textToSpeech' : 'live'
    const voicePreference = voice?.[voiceKey]
    const executionKey = voiceKey === 'live' ? 'liveVoiceExecution' : voiceKey + 'Execution'
    const voiceOverride = (purpose === 'stt' || purpose === 'tts' || purpose === 'live') && sessionVoiceRoute(metadata, purpose)
    const source = generation ? generation.sessionSource === 'agent' ? generation.agentInherited ? 'global' : 'profile'
      : generation.sessionSource === 'created' ? 'created' : 'session'
      : purpose === 'chat' ? 'active' : voiceOverride || metadata[executionKey] !== undefined ? 'session'
        : profile && Object.hasOwn(profile, executionKey) ? 'profile' : 'global'
    const blocked = generation?.sessionBlocked || choice === 'off' || plan.reason === 'disabled'
    const target: Destination = blocked ? { reason: 'disabled' } : destination(purpose)
    return { source, mode: blocked ? 'off' : choice === 'auto' ? 'auto' : 'fixed', target,
      localOnly: plan.localOnly, revision: [choice, plan, profile?.id, installationId, metadata.extensionAgentScope,
        metadata.workspacePath, metadata.workspaceSlot, metadata.secretaryRoleId,
        ...(generation || purpose === 'chat' ? [] : [voicePreference?.channelId, voicePreference?.googleModel, voicePreference?.openaiModel,
          purpose === 'tts' ? voice?.textToSpeech?.minimaxModel : undefined,
          purpose === 'live' ? [voice?.live?.qwenModel, voice?.live?.doubaoVoiceModel,
            isLocalLiveChannelId(live) ? readLocalLiveRoute(liveRouteForModel(voice?.live, live)) : undefined,
            target.provider && target.model ? liveProfile(voice?.live, target.provider, target.model) : undefined] : undefined,
          purpose === 'live' ? voice?.live?.videoModel : undefined])] }
  }

  function supports(item: DirectoryItem, purpose: ModelPurpose) {
    const { provider, model } = item
    if (!item.capabilities.includes(purpose) || !Object.hasOwn(config.providers, provider)) return false
    const channel = config.providers[provider]!
    if (channel.modelPolicyUnavailable || config.providerApiKeyStoreUnavailable && item.source !== 'local' && channel.authType !== 'oauth') return false
    switch (purpose) {
      case 'chat': return true
      case 'image':
      case 'image-edit': {
        const edit = purpose === 'image-edit'
        const local = registeredGenerationTarget(channel, 'image', model, edit)
        return (!local || local.model === model) && !!inspectConfiguredModalityChannel(provider, config,
          endpoint => endpoint.supportsImageGeneration && (!edit || endpoint.supportsImageEdit))
      }
      case 'live': return liveReady(provider, model)
      case 'tts':
      case 'stt': {
        const endpoint = inspectConfiguredVoiceChannel(provider, config)?.endpoint
        return purpose === 'tts' ? !!endpoint?.supportsTextToSpeech : !!endpoint?.supportsSpeechToText
      }
      case 'video': return channel.localRuntime?.engine === 'generation'
        ? registeredGenerationTarget(channel, 'video', model)?.model === model : supportsVideoModelForChannel(provider, model)
      case 'audio': return !resolveAudioRoute(scoped, { channelId: provider, model }).reason
      case 'model3d': return channel.localRuntime?.engine === 'generation'
        ? registeredGenerationTarget(channel, 'model3d', model)?.model === model : provider === 'tencent_hunyuan'
    }
  }
  return { preference, supports, scoped, chat, profile, settings, channel }
}

/** A suggested preset is explanatory only. Never turn a blocked ID into a selected model. */
function unavailableHint(config: AppConfig, provider: string | undefined, kind: keyof NonNullable<AutomaticModalityModels['unavailable']>) {
  if (!provider || !Object.hasOwn(config.providers, provider)) return
  if (provider === 'volcengine' && kind === 'live' && !inspectConfiguredVoiceChannel('doubao_voice', config)?.endpoint.supportsLiveVoice) {
    return { reason: 'doubao_voice_key' } as const
  }
  if (provider === 'deepseek' && kind !== 'stt' && kind !== 'tts') return { reason: 'unsupported' } as const
  if (provider === 'google-vertex' && kind === 'image') return { reason: 'unsupported' } as const
  const channel = config.providers[provider]
  if (!channel || channel.modelAllowlistUnavailable || channel.modelPolicy?.disabled) return
  const preset = automaticModalityModels.get(provider)?.find(([purpose]) => purpose === kind)?.[1]
    ?? (kind === 'video' ? (provider === 'openai' ? CURATED_OPENAI_VIDEO_MODELS : curatedGoogleVideoModels(provider))[0]?.id : undefined)
  if (preset && decideModel(channel, preset).reason === 'model_not_allowed') {
    return { reason: 'not_enabled', preset } as const
  }
}

/** Preview the automatic option even if the session currently pins a different model. */
export function previewAutomaticModalityModels(config: AppConfig, metadata: Metadata, provider?: string): AutomaticModalityModels {
  const scope = sessionModelScope(config, {
    ...metadata, speechToTextRoute: 'auto', liveVoiceRoute: 'auto', textToSpeechRoute: 'auto',
    imageGenerationRoute: 'auto', videoGenerationRoute: 'auto',
  }, provider ? { provider } : undefined)
  const models: AutomaticModalityModels = {}
  for (const kind of ['stt', 'live', 'tts', 'image', 'video'] as const) {
    try {
      const { mode, target, localOnly } = scope.preference(kind)
      if (mode !== 'auto') continue
      if (target.reason || !target.model || !target.provider) {
        const hint = !localOnly && unavailableHint(config, scope.channel, kind)
        if (hint) (models.unavailable ??= {})[kind] = hint
        continue
      }
      if (localOnly && !readModelDirectory(config, target.provider).some(row => row.source === 'local' && row.model === target.model)) continue
      models[kind] = { channelId: target.provider, model: target.model }
    } catch {
      // An unavailable directory or plugin must not hide unrelated previews.
      models[kind] = null
    }
  }
  return models
}
