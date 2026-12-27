// SPDX-License-Identifier: MPL-2.0
import { packageById } from '@shared/contracts/localModelCatalog'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { model3dViewNames, validateModel3dArgs } from '@shared/tools/model3dGeneration'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { callModalityProvider } from '../../extensions/extension-modality-provider'
import { ExtensionOperationError, isExtensionRecord } from '../../extensions/extension-validation'
import { resolveProviderHostFetch } from '../../providers/protocol/host-fetch'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { generateTrackedMedia, type GenerationHooks } from '../video-generation/tracked-media-generation'
import { VideoGenerationError } from '../video-generation/video-lifecycle'
import { receiveGeneratedFile, type VideoMedia } from '../video-generation/video-storage'
import type { VideoInvocationOptions } from '../video-generation/video-execution'
import { prepareGeneration } from '../generation-parameters'
import { generationValue, registeredGenerationTarget } from '../../providers/local/generation-models'
import { requestModel3d } from './model3d-transport'
import { resolveModel3dRoute } from './model3d-routing'

type Args = Readonly<Record<string, unknown>>

/** Only the host can bind a local path or a plugin lease to a reference. Never pass a path as a model argument. */
export async function withGeneratedModel3d<T>(args: Args, files: Record<string, string>, signal: AbortSignal,
  consume: (file: VideoMedia) => Promise<T>, config: AppConfig = loadConfig(), fetchImpl = resolveProviderHostFetch(),
  beforeSubmit?: () => void, hooks?: GenerationHooks) {
  signal.throwIfAborted()
  if (Object.keys(files).some(key => key !== 'sourceImage') || args.sourceImage !== undefined && !files.sourceImage) {
    throw new VideoGenerationError('model3d_invalid_media', '3D 模型参考图不可用。')
  }
  validateModel3dArgs({ ...args, ...(files.sourceImage && { sourceImage: 'sourceImage' }) })
  const { channelId, model, reason } = resolveModel3dRoute(config, args, Object.keys(files))
  if (reason || !channelId || !model) throw new ExtensionOperationError(reason === 'unsupported_input' ? 'unavailable' : 'not_configured',
    reason === 'disabled' ? '3D 生成已关闭。' : reason === 'unsupported_input' ? '此模型不支持参考图。' : '请检查 3D 生成渠道和模型。')
  const params: Record<string, string | number | boolean | Record<string, string>> = { model }
  if (args.viewUrls !== undefined) {
    if (channelId !== 'tencent_hunyuan' || !isExtensionRecord(args.viewUrls)) {
      throw new VideoGenerationError('model3d_unsupported_input', '多视角参考图仅支持腾讯混元渠道。')
    }
    const urls: Record<string, string> = {}
    for (const view of model3dViewNames) {
      if (!Object.hasOwn(args.viewUrls, view)) continue
      const url = args.viewUrls[view]
      if (typeof url === 'string') urls[view] = url
    }
    params.viewUrls = urls
  }
  for (const name of ['prompt', 'mode', 'faceCount', 'pbr', 'textureResolution']) {
    const value = args[name]
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') params[name] = value
  }
  const provider = !channelId.startsWith('plugin:') && config.providers[channelId]
  const local = provider ? registeredGenerationTarget(provider, 'model3d', model)?.options : undefined
  if (local) {
    const mode = generationValue(local.mode, typeof params.mode === 'string' ? params.mode : undefined, local.locked)
    if (mode) params.mode = mode
    const visual = provider && packageById(provider.localRuntime?.managedPackage)?.visual
    if (visual) {
      if (Object.keys(files).length || params.pbr || params.textureResolution || params.faceCount !== undefined) {
        throw new VideoGenerationError('model3d_unsupported_input', '此本机模型支持文字生成顶点色网格或白模，不支持参考图、指定面数或 PBR 贴图。')
      }
      params.mode ??= visual.modes?.includes('textured') ? 'textured' : 'geometry'
    }
    validateModel3dArgs({ ...args, ...(files.sourceImage && { sourceImage: 'sourceImage' }), ...params })
  }
  if (hooks?.lifecycle.prepared) {
    const plan = prepareGeneration(config, 'model3d', channelId, model, hooks.request ?? args, local, hooks.generationContext)
    const submitted = { ...params }
    if (channelId === 'tencent_hunyuan') {
      submitted.mode ??= 'textured'
      if (submitted.mode === 'geometry') delete submitted.pbr
    }
    hooks.lifecycle.prepared(plan.record(submitted, [...Object.keys(files),
      ...Object.keys(isExtensionRecord(params.viewUrls) ? params.viewUrls : {})]))
  }
  // Host fetch accounts for native submissions. beforeSubmit is the equivalent hook for MCP.
  if (channelId.startsWith('plugin:')) return callModalityProvider({ kind: 'model3d', channelId, files, args: params, signal, beforeSubmit },
    async (_metadata, file) => {
      if (!file || file.mimeType !== 'model/gltf-binary') throw new VideoGenerationError('model3d_invalid_result', '插件未返回 GLB 模型。')
      // The plugin directory disappears after consume. Retain a verified, private stage first.
      const stream = Readable.toWeb(createReadStream(file.path, { signal }))
      return receiveGeneratedFile({ response: new Response(stream as ReadableStream<Uint8Array>) }, signal, consume, 'model3d', hooks?.stage)
    })
  const result = await requestModel3d({ channelId, params, config, files, signal, fetchImpl, lifecycle: hooks?.lifecycle })
  return receiveGeneratedFile(result, signal, consume, 'model3d', hooks?.stage)
}

export async function generateModel3dArtifact(
  args: Args, sessionId: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort,
  signal: AbortSignal, readOnly: boolean, options: VideoInvocationOptions = {},
) {
  signal.throwIfAborted()
  validateModel3dArgs(args)
  return generateTrackedMedia({ kind: 'model3d', output: args.outputPath, inputs: { sourceImage: args.sourceImage },
    resolve: resolveModel3dRoute, generate: withGeneratedModel3d }, args, sessionId, context, authority, signal, readOnly, options)
}
