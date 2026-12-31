// SPDX-License-Identifier: MPL-2.0
import { packageById } from '@shared/contracts/localModelCatalog'
import { acceptsVllmReferences, videoInputKind } from './video-inputs'
import type { DirectoryItem } from '@shared/providers/modelDirectory'
import { supportsVideoModelForChannel as routable } from '@shared/contracts/modalityRouting'
import { channelFeatures } from '../../providers/catalog/directory-projection'
import type { AppConfig } from '../../config/config-store'
import { modalityProviderCandidates, pluginModalityIssue } from '../../extensions/extension-modality-provider'
import { decideProviderModel } from '../../providers/catalog/model-admission'
import { readModelDirectory } from '../../providers/catalog/model-directory'
import { allowsModalityKeyFailover, isLocalModalityEndpoint } from '../modality-provider-credentials'
import { registeredGenerationTarget } from '../../providers/local/generation-models'
import { videoCredentials } from './video-request'
import { hasArkVideoCredentials } from './ark-video'

/** Only inspect configuration and cached directory evidence. Never allocate a credential or probe an endpoint. */
function configured(config: AppConfig, id: string): boolean {
  const settings = Object.hasOwn(config.providers, id) ? config.providers[id] : undefined
  if (!settings || settings.modelPolicy?.disabled || settings.authType === 'oauth' || settings.protocolAdapterId) return false
  if (id === 'volcengine') return hasArkVideoCredentials(config)
  const local = isLocalModalityEndpoint(settings.baseUrl)
  const fixed = !allowsModalityKeyFailover(settings) && settings.activeApiKeyId
  for (const key of videoCredentials(config, id)) {
    if (fixed && fixed !== key.credentialId) continue
    if (local && !isLocalModalityEndpoint(key.effectiveBaseUrl)) continue
    if (channelFeatures(id, key.effectiveBaseUrl).supportsVideoGeneration) return true
  }
  return false
}

function visibleVideos(config: AppConfig, id: string): DirectoryItem[] {
  const provider = config.providers[id]
  return readModelDirectory(config, id).filter(row => row.available && row.visible && row.capabilities.includes('video')
    && routable(id, row.model) && (!provider?.localRuntime?.managedPackage || registeredGenerationTarget(provider, 'video', row.model)?.model === row.model))
}

function orderedChannels(config: AppConfig) {
  // Preserve the prior channel order without treating a chat-only relay as a video provider.
  const ids = Object.keys(config.providers).filter(id => id !== 'google' && id !== 'google-vertex')
  return [...ids, 'google-vertex', 'google'].filter(id => configured(config, id))
}

export function videoChannelCandidates(config: AppConfig) {
  const channels = orderedChannels(config).filter(id => visibleVideos(config, id).length)
  return [...channels, ...modalityProviderCandidates('video').map(item => item.channelId)]
}

interface VideoRoute {
  channelId: string | undefined
  model: string | undefined
  reason: string | undefined
}

export function resolveVideoRoute(
  config: AppConfig,
  args: Readonly<Record<string, unknown>> = {},
  inputNames?: readonly string[],
  recovering = false,
  authority: 'agent' | 'binding' = 'agent',
): VideoRoute {
  // Discovery has no invocation yet. Only an actual empty input list means text-only.
  const files = inputNames ?? []
  const saved = config.videoGenerationSettings
  const fixed = saved?.channelId ?? (saved?.execution === 'auto' ? undefined : saved?.execution)
  const selected = args.channelId ?? args.provider ?? fixed
  const requested = typeof args.model === 'string' ? args.model.trim() : undefined
  if (saved?.execution === 'off') return { channelId: undefined, model: undefined, reason: 'disabled' }
  const mixedMedia = files.some(name => videoInputKind(name) !== 'image')
  if (selected !== undefined) {
    const channelId = typeof selected === 'string' ? selected : undefined
    const model = requested ?? (fixed === channelId ? saved?.model : undefined)
    const provider = channelId && Object.hasOwn(config.providers, channelId) ? config.providers[channelId] : undefined
    const local = provider && registeredGenerationTarget(provider, 'video', model, false, recovering ? undefined : inputNames)
    if (mixedMedia && channelId !== 'meta_muse' && !acceptsVllmReferences(local?.options, files)) {
      return { channelId, model, reason: 'unsupported_input' }
    }
    if (channelId?.startsWith('plugin:')) {
      return { channelId, model, reason: pluginModalityIssue('video', channelId, model, files) }
    }
    if (!channelId || !configured(config, channelId)) return { channelId, model, reason: 'missing_channel' }

    if (files.length && packageById(config.providers[channelId]?.localRuntime?.managedPackage)?.visual?.input === 'text') {
      return { channelId, model, reason: 'unsupported_input' }
    }
    if (local) {
      const manual = authority === 'binding' || recovering || fixed === channelId && local.model === saved?.model
      const reason = !manual && local.model && !decideProviderModel(channelId, config.providers[channelId]!, local.model).automatic
        ? 'manual_only' : local.reason
      return { channelId, model: local.model ?? model, reason }
    }

    // A fixed ID may be an unlisted deployment (e.g. an Ark Endpoint ID). Respect the
    // account allowlist and any known revocation even when the directory is empty.
    const rows = readModelDirectory(config, channelId)
    const id = model ?? rows.find(row => row.visible && row.automatic && row.capabilities.includes('video') && routable(channelId, row.model))?.model
    if (!id || (!recovering && !routable(channelId, id))) return { channelId, model: id, reason: 'missing_model' }
    const policy = decideProviderModel(channelId, config.providers[channelId]!, id)
    const entry = rows.find(row => row.model === id)
    const manual = authority === 'binding' || recovering || fixed === channelId && id === saved?.model
    const reason = policy.reason ?? (!manual && !policy.automatic ? 'manual_only' : undefined) ?? (entry && !entry.available ? entry.reason ?? 'missing_model' : undefined)
    return { channelId, model: id, reason }
  }

  // Automatic mode binds the model and provider together. Never carry a stale ID
  // into another provider or infer availability from a successful credential check.
  for (const channelId of orderedChannels(config)) {
    if (mixedMedia && channelId !== 'meta_muse'
      && !(requested && acceptsVllmReferences(config.providers[channelId]?.localRuntime?.generationModels?.[requested], files))) continue
    if (files.length && packageById(config.providers[channelId]?.localRuntime?.managedPackage)?.visual?.input === 'text') continue
    const provider = config.providers[channelId]!
    const row = visibleVideos(config, channelId).find(item => item.automatic && (!requested || item.model === requested)
      && (provider.localRuntime?.engine !== 'generation' || registeredGenerationTarget(provider, 'video', item.model, false, inputNames)?.model === item.model))
    if (row) return { channelId, model: row.model, reason: undefined }
  }
  if (mixedMedia) return { channelId: undefined, model: requested, reason: 'unsupported_input' }
  for (const { channelId, provider } of modalityProviderCandidates('video')) {
    const candidates = provider.models?.filter(row => !row.modalities || row.modalities.includes('video'))
    if (requested && !candidates?.some(row => row.id === requested)) continue
    if (provider.models?.length && !candidates?.length) continue
    const model = requested ?? candidates?.[0]?.id
    if (!pluginModalityIssue('video', channelId, model, files)) return { channelId, model, reason: undefined }
  }
  return { channelId: undefined, model: requested, reason: requested ? 'missing_model' : 'missing_channel' }
}
