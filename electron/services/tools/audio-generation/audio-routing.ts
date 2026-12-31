// SPDX-License-Identifier: MPL-2.0
import { localAudioProfile, type AudioProfile } from '@shared/contracts/localModelCatalog'
import { SEED_AUDIO_MODEL, normalizeAudioExecution } from '@shared/contracts/modalityRouting'
import type { AppConfig } from '../../config/config-store'
import { readModelDirectory } from '../../providers/catalog/model-directory'
import { managedModel } from '../../providers/local/managed-models'
import { registeredGenerationTarget } from '../../providers/local/generation-models'
import { hasArkVideoCredentials } from '../video-generation/ark-video'

type Route = { channelId?: string; model?: string; reason?: string }

export function supportsDuration(profile: AudioProfile, seconds: number) {
  return (profile.minSeconds === undefined || seconds >= profile.minSeconds)
    && (profile.maxSeconds === undefined || seconds <= profile.maxSeconds)
    && (profile.durationDigits === undefined || Number.isInteger(seconds * 10 ** profile.durationDigits))
}

/** Discovery must not start a local process or allocate a cloud credential. */
export function resolveAudioRoute(
  config: AppConfig, args: Readonly<Record<string, unknown>> = {}, _files?: readonly string[], recovery = false,
): Route {
  const saved = config.audioGenerationSettings
  const mode = normalizeAudioExecution(saved?.execution ?? saved?.channelId ?? 'auto')
  if (!mode || mode === 'off') return { reason: 'disabled' }
  const fixed = mode === 'auto' ? undefined : mode
  const channel = args.channelId ?? fixed
  const model = args.model ?? (fixed && channel === fixed ? saved?.model : undefined)
  // Try all eligible local targets before returning a local failure. Never turn it into a billable retry.
  let failure: string | undefined
  let invalidParameters: Route | undefined
  for (const [id, provider] of Object.entries(config.providers)) {
    if (channel && channel !== id || id === 'volcengine') continue
    const settings = provider.localRuntime
    if (provider.localRuntimeUnavailable || settings?.engine !== 'generation'
      || !Object.values(settings.generationModels ?? {}).some(entry => entry.kind === 'audio')) continue
    for (const row of readModelDirectory(config, id)) {
      if (model && model !== row.model || !row.available || !row.capabilities.includes('audio')) continue
      if (!recovery && fixed !== id && !(row.visible && row.automatic)) continue
      if (registeredGenerationTarget(provider, 'audio', row.model)?.model !== row.model) continue
      const profile = localAudioProfile(settings, row.model)
      if (args.kind && !profile.kinds.some(k => k === args.kind)) {
        failure ??= 'unsupported_input'
        continue
      }
      if (settings.managedPackage) {
        try {
          if (!managedModel(settings.managedPackage, settings).ready) {
            failure ??= 'model_not_installed'
            continue
          }
        } catch { failure ??= 'model_storage_unavailable'; continue }
      }
      const target = { channelId: id, model: row.model }
      const media = settings.generationModels?.[row.model]?.media
      if (!model && (typeof args.durationSec === 'number' && !supportsDuration(profile, args.durationSec)
        || typeof args.steps === 'number' && profile.steps && !profile.steps.includes(args.steps)
        || typeof args.seed === 'number' && profile.maxSeed !== undefined && args.seed > profile.maxSeed
        || media?.protocol === 'comfyui' && ['durationSec', 'steps', 'seed'].some(key =>
          args[key] !== undefined && !Object.hasOwn(media.bindings, key)))) {
        // Keep a local target for a precise validation error if no other local model matches.
        invalidParameters ??= target
        continue
      }
      return target
    }
  }
  if (invalidParameters) return invalidParameters
  if (failure) return { reason: failure }
  if (channel && channel !== 'volcengine' || model && model !== SEED_AUDIO_MODEL || !hasArkVideoCredentials(config)) {
    return { reason: 'missing_channel' }
  }
  const row = readModelDirectory(config, 'volcengine').find(item => item.model === SEED_AUDIO_MODEL)
  if (!row?.available || !row.capabilities.includes('audio') || fixed !== 'volcengine' && !(row.automatic && row.visible)) {
    return { reason: 'missing_model' }
  }
  return { channelId: 'volcengine', model: SEED_AUDIO_MODEL }
}
