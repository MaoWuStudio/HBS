// SPDX-License-Identifier: MPL-2.0
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { generationScope } from '@shared/contracts/generationScopes'
import { DEFAULT_GOOGLE_LIVE_MODEL, DEFAULT_OPENAI_LIVE_MODEL,
  resolveLiveVoiceExecutionPreference, resolveSpeechToTextExecutionPreference, resolveTextToSpeechExecutionPreference } from '@shared/contracts/voiceRouting'
import { META_LIVE } from '@shared/providers/capabilities/meta'
import { supportsLiveModelForChannel, supportsVideoModelForChannel, type AutomaticModalityModels } from '@shared/contracts/modalityRouting'
import { modelAccessPlan, type ModelPurpose } from './agent-model-access'
import type { DirectoryItem } from '@shared/providers/modelDirectory'
import { readModelDirectory } from './model-directory'
import type { AppConfig } from '../../config/config-store'
import { generationSettingsSnapshot } from '../../config/modality-settings'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { scopedGenerationConfig } from '../../persistence/session-generation'
import { inheritSessionLiveVoiceExecution, inheritSessionSpeechToTextExecution, inheritSessionTextToSpeechExecution, scopedVoiceConfig } from '../../persistence/session-modality-preferences'
import { sessionVoiceRoute } from '@shared/contracts/sessionVoiceRoutes'
import { voiceDestination } from '../../extensions/background-modality-routing'
import { resolveImageRoute } from '../../tools/image-generation/runtime-image-generation-service'
import { resolveVideoRoute } from '../../tools/video-generation/video-routing'
import { resolveModel3dRoute } from '../../tools/model3d-generation/model3d-routing'
import { inspectConfiguredModalityChannel } from '../../tools/modality-provider-credentials'
import { inspectConfiguredVoiceChannel } from '../../voice/runtime-voice-service'
import { buildOrderedLiveChannels, openAiLiveReadiness } from '../../voice/live-voice-session-service'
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
  const voice = scopedVoiceConfig(config, metadata).voiceSettings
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
    activeApiProvider: chat.provider })
  const admissions = new Map<string, ReturnType<typeof providerAdmission>>()
  function admission(provider: string) {
    const entry = admissions.get(provider) ?? providerAdmission(provider, config.providers[provider]!)
    admissions.set(provider, entry)
    return entry
  }
  function liveReady(provider: string, model: string) {
    if (!supportsLiveModelForChannel(provider, model) || !inspectConfiguredVoiceChannel(provider, config)?.endpoint.supportsLiveVoice) return false
    if (provider !== 'openai') return true
    return openAiLiveReadiness(config, model, admission(provider)).ready
  }

  function destination(purpose: ModelPurpose): Destination {
    switch (purpose) {
      case 'chat': return chat
      case 'image':
      case 'image-edit': return resolveImageRoute(scoped, purpose === 'image-edit', chat.provider)
      case 'model3d':
      case 'video': {
        const route = purpose === 'video' ? resolveVideoRoute(scoped) : resolveModel3dRoute(scoped)
        return { provider: route.channelId, model: route.model, reason: route.reason }
      }
      case 'stt':
      case 'tts': return voiceDestination(scoped, purpose, undefined, chat.provider)
      case 'live':
        for (const provider of voiceOrder) {
          if (!Object.hasOwn(config.providers, provider)) continue
          const view = admission(provider)
          const preset = provider === 'meta_muse' ? META_LIVE : provider === 'openai' ? DEFAULT_OPENAI_LIVE_MODEL : DEFAULT_GOOGLE_LIVE_MODEL
          const saved = provider === 'meta_muse' ? META_LIVE : provider === 'openai' ? voice?.live?.openaiModel : voice?.live?.googleModel
          const model = live === 'auto' ? view.resolve('live', preset) : saved || preset
          for (const candidate of new Set([model, voice?.live?.videoModel])) {
            if (!candidate) continue
            const policy = view.decide(candidate, 'live')
            if (policy.available && (live !== 'auto' || policy.automatic) && liveReady(provider, candidate)) {
              return { provider, model: candidate }
            }
          }
        }
        return { reason: 'missing_model' }
    }
  }

  function preference(purpose: ModelPurpose) {
    const plan = modelAccessPlan(routes, metadata, purpose, purpose === 'chat' && chat.model ? { provider: chat.provider, modelId: chat.model } : undefined)
    const kind = purpose === 'image-edit' ? 'image' : purpose
    const generation = kind === 'image' || kind === 'video' || kind === 'model3d'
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
    const target = blocked ? { reason: 'disabled' } : destination(purpose)
    return { source, mode: blocked ? 'off' : choice === 'auto' ? 'auto' : 'fixed', target,
      localOnly: plan.localOnly, revision: [choice, plan, profile?.id, installationId, metadata.extensionAgentScope,
        metadata.workspacePath, metadata.workspaceSlot, metadata.secretaryRoleId,
        ...(generation || purpose === 'chat' ? [] : [voicePreference?.channelId, voicePreference?.googleModel, voicePreference?.openaiModel, purpose === 'live' ? voice?.live?.videoModel : undefined])] }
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
      case 'model3d': return channel.localRuntime?.engine === 'generation'
        ? registeredGenerationTarget(channel, 'model3d', model)?.model === model : provider === 'tencent_hunyuan'
    }
  }
  return { preference, supports, scoped, chat, profile, settings }
}

/** Preview the automatic option even if the session currently pins a different
 * model. Only the chosen channel and model IDs cross the renderer boundary. */
export function previewAutomaticModalityModels(config: AppConfig, metadata: Metadata, provider?: string): AutomaticModalityModels {
  const scope = sessionModelScope(config, {
    ...metadata, speechToTextRoute: 'auto', liveVoiceRoute: 'auto', textToSpeechRoute: 'auto',
    imageGenerationRoute: 'auto', videoGenerationRoute: 'auto',
  }, provider ? { provider } : undefined)
  const models: AutomaticModalityModels = {}
  for (const kind of ['stt', 'live', 'tts', 'image', 'video'] as const) {
    try {
      const { mode, target, localOnly } = scope.preference(kind)
      if (mode !== 'auto' || target.reason || !target.model || !target.provider) continue
      if (localOnly && !readModelDirectory(config, target.provider).some(row => row.source === 'local' && row.model === target.model)) continue
      models[kind] = { channelId: target.provider, model: target.model }
    } catch {
      // An unavailable directory or plugin must not hide unrelated previews.
      models[kind] = null
    }
  }
  return models
}
