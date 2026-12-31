// SPDX-License-Identifier: MPL-2.0
import { isEnginePackage, packageById } from '@shared/contracts/localModelCatalog'
import { matchesComfyFiles } from '@shared/contracts/localMedia'
import { managedModel } from './managed-models'
import { acceptsGenerationModel, type LocalGenerationModel } from '@shared/contracts/localRuntime'
import { decideModel, type DirectoryCapability } from '@shared/providers/modelDirectory'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'

type MediaKind = 'image' | 'video' | 'model3d' | 'audio'

export function generationCapabilities(model: LocalGenerationModel): DirectoryCapability[] {
  return model.kind === 'image-edit' ? ['image', 'image-edit'] : [model.kind]
}

/** Service registration is authoritative even when GET /models is absent or stale. */
export function registeredGenerationTarget(
  channel: ApiProviderConfig, kind: MediaKind, id?: string, edit = false, files?: readonly string[],
): { model?: string; options?: LocalGenerationModel; reason?: string } | undefined {
  const runtime = channel.localRuntime
  if (runtime?.engine !== 'generation') return undefined
  if (typeof channel.baseUrl !== 'string' || !isLoopbackProviderEndpoint(channel.baseUrl) || channel.authType === 'oauth' || channel.protocolAdapterId ||
    channel.modelPolicy?.disabled || channel.modelPolicyUnavailable || channel.modelAllowlistUnavailable) return { reason: 'missing_channel' }
  const models = runtime.generationModels ?? {}
  for (const [model, options] of Object.entries(models)) {
    if (id && model !== id) continue
    const policy = decideModel(channel, model)
    if (!options.enabled || !policy.available || (!id && (!policy.visible || !policy.automatic))) continue
    if (!generationCapabilities(options).includes(kind) || !acceptsGenerationModel(runtime.generationProtocol ?? 'openai', options)) continue
    if (edit && options.kind !== 'image-edit' || options.media?.protocol === 'comfyui' && (
      !edit && options.kind === 'image-edit' || files && !matchesComfyFiles(options.media, files)
    )) {
      if (id) return { reason: 'unsupported_input' }
      continue
    }
    if (runtime.managedPackage && (isEnginePackage(runtime.managedPackage) || packageById(runtime.managedPackage)?.visual)) {
      try {
        if (!managedModel(runtime.managedPackage, runtime).ready) return { reason: 'model_not_installed' }
      } catch { return { reason: 'model_storage_unavailable' } }
    }
    return { model, options }
  }
  return { reason: 'missing_model' }
}

export function generationValue<T extends string>(configured: T | undefined, requested: T | undefined, locked?: boolean) {
  if (locked && configured && requested && requested !== configured) throw new Error('该生成参数已固定，请检查本地模型设置。')
  return requested ?? configured
}
