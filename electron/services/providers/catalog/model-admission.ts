// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel } from '@shared/providers/capabilities/speech'
import { realtimeModel } from '@shared/providers/capabilities/realtimeVoice'
import { isGeminiTranscribe1Model, supportsLiveModelForChannel, supportsLiveVideoInput } from '@shared/contracts/modalityRouting'
import { DEFAULT_OPENAI_LIVE_MODEL, DEFAULT_OPENAI_STT_MODEL, DEFAULT_OPENAI_VIDEO_LIVE_MODEL } from '@shared/contracts/voiceRouting'
import { referenceOnly } from '@shared/providers/catalogSelection'
import { recommendedService } from '@shared/providers/catalogRecommendations'
import { automaticModalityTarget, type AutomaticPurpose } from '@shared/providers/modelDefaults'
import type { DirectoryCapability } from '@shared/providers/modelDirectory'
import { decideModel } from '@shared/providers/modelDirectory'
import { isRetiringModel } from '@shared/providers/providerModelCatalog'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import type { ProviderModelCatalogService, ProviderModelCatalogSource } from './provider-model-catalog'

// Keep the configuration reader independent of discovery transports and provider runtimes.
let hostCatalog: ProviderModelCatalogService | undefined
export function installProviderModelCatalogService(value: ProviderModelCatalogService) {
  hostCatalog = value
  return () => { if (hostCatalog === value) hostCatalog = undefined }
}
export function currentProviderModelCatalogService() { return hostCatalog }

export function catalogScope(settings: ApiProviderConfig) {
  const pool = settings.keyRotationMode === 'round_robin' || settings.keyRotationMode === 'failover'
  const active = settings.authType === 'oauth' ? settings.activeOAuthCredentialId : settings.activeApiKeyId
  return { pool, active }
}

export function selectCatalogSources(provider: string, all: ProviderModelCatalogSource[],
  policy?: ProviderModelCatalogSource['scopePolicy'], owner = currentProviderModelCatalogService()) {
  const eligible = all.filter(s => !s.error && (policy?.pool || !policy?.active || s.config.credentialIdentity === policy.active))
  return policy?.pool && owner ? owner.healthySources(provider, eligible) : eligible
}

export function executableSources(provider: string, settings: ApiProviderConfig, all: ProviderModelCatalogSource[]) {
  return selectCatalogSources(provider, all, catalogScope(settings))
}

export function approvedReference(channel: ApiProviderConfig, model: string, provider: string, direct?: boolean) {
  return channel.modelPolicy?.selection?.pinned?.includes(model) || channel.defaultModel === model
    || (channel.modelAllowlistMode !== 'implicit' && channel.modelAllowlist?.includes(model))
    || direct && channel.modelPolicy?.selection?.preset === 'recommended' && recommendedService(provider, model)
}

/** A synchronous, per-operation view. Never cache this across dispatches. */
export function providerAdmission(provider: string, channel: ApiProviderConfig) {
  const snapshot = hostCatalog?.executableSnapshot(provider, channel)
  const enabled = new Set(snapshot?.enabledModelIds)
  const byId = new Map(snapshot?.models.map(row => [row.id, row]))
  const dynamic = channel.modelPolicy?.selection && channel.modelAllowlistMode !== 'explicit'
    && (channel.modelAllowlistMode === 'implicit' || !channel.modelAllowlist?.length)
  function select(purpose: AutomaticPurpose, preset: string) {
    if ((purpose === 'live' || isSpeechChannel(provider) && (purpose === 'tts' || purpose === 'stt')) && channel.modelAllowlistMode === 'explicit' && !decide(preset, purpose).automatic) {
      return automaticModalityTarget(provider, purpose, preset, snapshot?.models ?? [],
        new Set(channel.modelAllowlist), channel.modelPolicy, 'explicit') ?? preset
    }
    if (!dynamic || !snapshot?.dynamicSelection) return preset
    return automaticModalityTarget(provider, purpose, preset, snapshot.models, enabled, channel.modelPolicy) ?? preset
  }
  function decide(model: string, purpose?: DirectoryCapability) {
    const row = byId.get(model)
    const permitted = !dynamic || (snapshot?.dynamicSelection ? enabled.has(model)
      : channel.defaultModel === model || channel.modelPolicy?.selection?.pinned?.includes(model))
    const issue = provider === 'doubao_voice' && (purpose && purpose !== 'live' || !realtimeModel(provider, model)) ? 'unsupported_capability'
      : snapshot && !snapshot.sourceCount ? 'no_credentials'
      : snapshot?.unsupportedRegion && isGeminiTranscribe1Model(model) ? 'unsupported_location'
      : row?.availability === 'removed' ? 'model_removed'
      : row?.incompleteScope ? 'credential_scope_mismatch'
      : !permitted ? 'model_not_allowed'
      : purpose && row?.capabilities && !row.capabilities.includes(purpose) && (purpose === 'chat' || !referenceOnly(row))
        ? 'unsupported_capability' : undefined
    const unverified = row && (row.availability === 'stale' || row.ollamaCloud || referenceOnly(row) && !approvedReference(channel, model, provider, snapshot?.direct)
      || dynamic && isRetiringModel(row)
      || purpose && row.capabilities && !row.capabilities.includes(purpose))
    return { ...decideModel(channel, model, issue), ...(unverified && { automatic: false }) }
  }
  // Realtime's companion ASR can be absent from the standalone dictation catalog.
  // Use the same credential snapshot for availability, previews and the connection.
  function openAiCall(model: string, configuredStt?: string) {
    const preferred = select('stt', DEFAULT_OPENAI_STT_MODEL)
    if (provider !== 'openai' || !supportsLiveModelForChannel(provider, model)) return { ready: false, transcriptionModel: preferred }
    if (supportsLiveVideoInput(provider, model) || decide(preferred, 'stt').automatic) return { ready: true, transcriptionModel: preferred }
    const options = new Set([configuredStt?.trim(), 'gpt-live-transcribe', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe',
      'gpt-realtime-whisper', 'whisper-1', ...enabled, ...byId.keys()])
    for (const id of options) {
      if (!id || id === preferred) continue
      const row = byId.get(id)
      const dedicated = /^gpt-(?:live-transcribe|realtime-whisper)$/iu.test(id)
      if (!dedicated && !row?.capabilities?.includes('stt') && !/^(?:gpt-.*transcribe[\w.-]*|whisper-1)$/iu.test(id)) continue
      if (!enabled.has(id) && !channel.modelAllowlist?.includes(id) && !(dedicated && row)) continue
      if (decide(id, dedicated ? undefined : 'stt').automatic) return { ready: true, transcriptionModel: id }
      // Dedicated transcription models are not selectable as general chat or STT entries.
      if (dedicated && dynamic && snapshot?.sourceCount && snapshot.dynamicSelection && row
        && !channel.modelPolicy?.disabled && !channel.modelPolicy?.manualOnly?.includes(id)
        && !channel.modelPolicy?.selection?.excluded?.includes(id) && !referenceOnly(row)
        && !row.incompleteScope && !row.ollamaCloud && (!row.availability || row.availability === 'current')
        && row.lifecycle !== 'retired' && !isRetiringModel(row)) return { ready: true, transcriptionModel: id }
    }
    return { ready: false, transcriptionModel: preferred }
  }
  function resolve(purpose: AutomaticPurpose, preset: string) {
    const model = select(purpose, preset)
    if (provider === 'openai' && purpose === 'live' && preset === DEFAULT_OPENAI_LIVE_MODEL
      && !openAiCall(model).ready) {
      const video = select('live', DEFAULT_OPENAI_VIDEO_LIVE_MODEL)
      if ((enabled.has(video) || channel.modelAllowlist?.includes(video)) && supportsLiveVideoInput(provider, video)
        && decide(video, 'live').automatic) return video
    }
    return model
  }
  function fixedOpenAiCall(saved?: string, video?: string) {
    if (saved?.trim()) return saved.trim()
    // Older channel-only settings may have just a video selection. Never replace an explicit audio pin.
    if (video && supportsLiveVideoInput('openai', video) && !decide(DEFAULT_OPENAI_LIVE_MODEL, 'live').available) return video
    return DEFAULT_OPENAI_LIVE_MODEL
  }
  function inputModalities(model: string) {
    const row = byId.get(model)
    if (row && !row.incompleteScope && row.availability !== 'removed') return row.inputModalities
  }
  return { resolve, decide, openAiCall, fixedOpenAiCall, inputModalities }
}

export function automaticProviderModel(provider: string, channel: ApiProviderConfig | undefined,
  purpose: AutomaticPurpose, preset: string) {
  if (!channel || purpose !== 'live' && (!channel.modelPolicy?.selection || channel.modelAllowlistMode === 'explicit')) return preset
  return providerAdmission(provider, channel).resolve(purpose, preset)
}

/** Re-evaluate the policy against the current credential pool without a network read.
 * A model ID supplied by a caller never contributes to its own authorization. */
export function decideProviderModel(provider: string, settings: ApiProviderConfig, model: string, purpose?: DirectoryCapability) {
  if (provider !== 'doubao_voice' && !hostCatalog && !settings.modelPolicy?.selection) return decideModel(settings, model)
  return providerAdmission(provider, settings).decide(model, purpose)
}
