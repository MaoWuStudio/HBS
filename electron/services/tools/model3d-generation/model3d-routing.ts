// SPDX-License-Identifier: MPL-2.0
import { HUNYUAN_3D_MODELS, normalizeModel3dExecution } from '@shared/contracts/modalityRouting'
import { isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import type { AppConfig } from '../../config/config-store'
import { modalityProviderCandidates, pluginModalityIssue } from '../../extensions/extension-modality-provider'
import { decideProviderModel } from '../../providers/catalog/model-admission'
import { executableSources, readModelDirectory } from '../../providers/catalog/model-directory'
import { packageById } from '@shared/contracts/localModelCatalog'
import { registeredGenerationTarget } from '../../providers/local/generation-models'
import { buildProviderModelSources } from '../../providers/catalog/provider-model-catalog-sources'

type Route = { channelId?: string; model?: string; reason?: string }
const native = 'tencent_hunyuan'

/** Inspect only the eligible pool and directory. Never probe a provider or consume a key rotation slot. */
function nativeRoute(config: AppConfig, requested: string | undefined, manual: boolean): Route {
  const provider = config.providers[native]
  const selected = { channelId: native, ...(requested && { model: requested }) }
  if (!provider || provider.modelPolicy?.disabled || provider.authType === 'oauth' || provider.protocolAdapterId
    || config.providerApiKeyStoreUnavailable) return { ...selected, reason: 'missing_channel' }
  const sources = executableSources(native, provider, buildProviderModelSources(native, provider))
  if (!sources.length || !sources.every(({ config: source }) => source.apiKey?.trim() && isOfficialHunyuanEndpoint(source.baseUrl))) {
    return { ...selected, reason: 'missing_channel' }
  }
  const entry = readModelDirectory(config, native).find(item =>
    item.available && item.capabilities.includes('model3d') && HUNYUAN_3D_MODELS.some(row => row.id === item.model)
    && (requested ? item.model === requested && (manual || item.automatic) : item.automatic && item.visible))
  return entry ? { channelId: native, model: entry.model } : { ...selected, reason: 'missing_model' }
}

function pluginRoutes() {
  try { return modalityProviderCandidates('model3d') }
  catch { return [] }
}

export function resolveModel3dRoute(
  config: AppConfig,
  args: { channelId?: unknown; model?: unknown } = {},
  inputNames?: readonly string[],
  recovery = false,
  authority: 'agent' | 'binding' = 'agent',
): Route {
  const files = inputNames ?? []
  const saved = config.model3dGenerationSettings
  const mode = normalizeModel3dExecution(saved?.execution ?? saved?.channelId ?? 'auto')
  if (!mode || mode === 'off') return { reason: 'disabled' }
  const fixed = mode === 'auto' ? undefined : mode
  const channel = args.channelId ?? fixed
  const explicit = typeof args.model === 'string' && args.model.trim()
  if (args.model !== undefined && !explicit) return { reason: 'missing_model' }
  if (channel !== undefined && (typeof channel !== 'string' || !channel)) return { reason: 'missing_channel' }
  if (recovery && (!explicit || !channel || (channel !== native && config.providers[channel]?.localRuntime?.engine !== 'generation'))) return { reason: 'missing_model' }
  const requested = explicit || (fixed && fixed === channel && !recovery ? saved?.model : undefined)
  if (requested !== undefined && (typeof requested !== 'string' || !requested.trim())) return { reason: 'missing_model' }
  if (!channel || channel === native) {
    const result = nativeRoute(config, requested, recovery || authority === 'binding' || fixed === native && saved?.model === requested)
    if (channel || !result.reason) return result
  }
  for (const [id, provider] of Object.entries(config.providers)) {
    if (channel && id !== channel) continue
    const local = registeredGenerationTarget(provider, 'model3d', requested, false, recovery ? undefined : inputNames)
    if (!local) continue
    if (local.model) {
      if (files.length && packageById(provider.localRuntime?.managedPackage)?.visual?.input === 'text') {
        if (channel) return { channelId: id, reason: 'unsupported_input' }
        continue
      }
      const manual = recovery || authority === 'binding' || fixed === id && local.model === saved?.model
      if (manual || decideProviderModel(id, provider, local.model).automatic) return { channelId: id, model: local.model }
      if (channel) return { channelId: id, reason: 'manual_only' }
      continue
    }
    if (channel) return { channelId: id, reason: local.reason ?? 'missing_model' }
  }
  for (const { channelId, provider } of pluginRoutes()) {
    if (channel && channelId !== channel) continue
    const candidates = provider.models?.filter(item => !item.modalities || item.modalities.includes('model3d'))
    if (provider.models?.length && (!candidates?.length || requested && !candidates.some(item => item.id === requested))) {
      if (channel) return { channelId, ...(requested && { model: requested }), reason: 'missing_model' }
      continue
    }
    const model = requested ?? candidates?.[0]?.id ?? 'default'
    const reason = files.includes('sourceImage') && provider.capabilities?.imageReferences === false
      ? 'unsupported_input' : pluginModalityIssue('model3d', channelId, model, files)
    if (channel || !reason) return { channelId, model, ...(reason && { reason }) }
  }
  return { ...(channel && { channelId: channel }), ...(requested && { model: requested }),
    reason: !channel && requested ? 'missing_model' : 'missing_channel' }
}
