// SPDX-License-Identifier: MPL-2.0
import type { JsonObject } from '@hongbaoshu/harness-core'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { packageById } from '@shared/contracts/localModelCatalog'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { callModalityProvider } from '../../extensions/extension-modality-provider'
import { ExtensionOperationError } from '../../extensions/extension-validation'
import { prepareGeneration } from '../generation-parameters'
import { googleVideoProtocol } from '@shared/contracts/modalityRouting'
import { generationValue, registeredGenerationTarget } from '../../providers/local/generation-models'
import { resolveProviderHostFetch } from '../../providers/protocol/host-fetch'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import type { VideoInvocationOptions } from './video-execution'
import { generateTrackedMedia, type GenerationHooks } from './tracked-media-generation'
import { resolveVideoRoute } from './video-routing'
import { receiveGeneratedFile, type VideoMedia } from './video-storage'
import { videoInputs } from './video-inputs'
import { requestVideo } from './video-transport'
import { VideoGenerationError } from './video-lifecycle'

export { VideoGenerationError, resolveVideoRoute }
export { videoChannelCandidates } from './video-routing'

type VideoArgs = Readonly<Record<string, unknown>>
function videoParameters(args: VideoArgs, model: string | undefined, localSampling: boolean): JsonObject {
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('请输入视频描述。')
  const params: Record<string,string | number | boolean> = { prompt: args.prompt }
  if (model) params.model = model
  for (const key of ['negativePrompt','resolution','aspectRatio'] as const) {
    if (args[key] !== undefined && typeof args[key] !== 'string') throw new Error('视频参数无效。')
    if (typeof args[key] === 'string') params[key] = args[key]
  }
  for (const key of ['fps','durationSec','seed'] as const) {
    const value = args[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || (key !== 'seed' && value <= 0 && !(key === 'durationSec' && value === -1))) throw new Error('视频参数无效。')
    params[key] = value
  }
  for (const key of ['numFrames', 'steps', 'guidanceScale'] as const) {
    const value = args[key]
    if (value === undefined) continue
    if (!localSampling) throw new VideoGenerationError('video_unsupported_input', '当前视频协议不支持参数 ' + key + '。')
    if (typeof value !== 'number' || !Number.isFinite(value)
      || key !== 'guidanceScale' && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new VideoGenerationError('video_invalid_parameters', '视频参数无效，请检查 ' + key + '。')
    }
    params[key] = value
  }
  if (params.numFrames !== undefined && params.durationSec !== undefined) {
    throw new VideoGenerationError('video_invalid_parameters', '请在 numFrames 和 durationSec 中选择一项。')
  }
  if (args.generateAudio !== undefined) {
    if (typeof args.generateAudio !== 'boolean') throw new Error('视频音频选项无效。')
    params.generateAudio = args.generateAudio
  }
  return params
}

export async function withGeneratedVideo<T>(args: VideoArgs, files: Record<string,string>, signal: AbortSignal,
  consume: (file: VideoMedia) => Promise<T>, config: AppConfig = loadConfig(), fetchImpl = resolveProviderHostFetch(), beforeSubmit?: () => void, hooks?: GenerationHooks) {
  signal.throwIfAborted()
  const { channelId, model, reason } = resolveVideoRoute(config, args, Object.keys(files))
  if (reason || !channelId) throw new ExtensionOperationError(reason === 'unsupported_input' ? 'unavailable' : 'not_configured',
    reason === 'disabled' ? '视频生成已关闭。' : reason === 'missing_model' ? '所选视频模型不可用。'
      : reason === 'unsupported_input' ? '所选视频渠道不支持这些参考资料。' : '所选视频提供方未启用。')
  const provider = config.providers[channelId]
  const local = provider && registeredGenerationTarget(provider, 'video', model)?.options
  const plan = prepareGeneration(config, 'video', channelId, model, hooks?.request ?? args, local, hooks?.generationContext)
  const merged = { ...args }
  for (const [key, value] of Object.entries(plan.defaults)) {
    if (merged[key] !== undefined) continue
    // An explicit frame count replaces an inherited duration, never an explicit one.
    if (key === 'durationSec' && args.numFrames !== undefined) continue
    // Here the input frame determines the ratio. Preserve explicit arguments for Ark's own conflict check.
    if (key === 'aspectRatio' && files.firstFrame && channelId === 'volcengine'
      && /^(?:doubao-)?seedance-2[-.]5(?:-|$)/iu.test(model ?? '') && value !== 'adaptive') continue
    merged[key] = value
  }
  const sampling = !provider?.localRuntime?.managedPackage
    && (local?.media?.protocol === 'vllm-videos' || local?.media?.protocol === 'comfyui')
  const params = { ...videoParameters(merged, model, sampling) }
  if (channelId === 'meta_muse') {
    params.durationSec ??= 10
    params.aspectRatio ??= '16:9'
    params.resolution ??= '720p'
  }
  if (local) {
    const resolution = generationValue(local.resolution, typeof params.resolution === 'string' ? params.resolution : undefined, local.locked)
    if (resolution) params.resolution = resolution
    if (local.seed !== undefined && params.seed === undefined) params.seed = local.seed
  }
  const visual = packageById(provider?.localRuntime?.managedPackage)?.visual
  if (visual) {
    if (Object.keys(files).length || params.generateAudio && !visual.audio || params.negativePrompt && !visual.negativePrompt) {
      throw new VideoGenerationError('video_unsupported_input', '当前本机视频模型仅支持文字生成无声视频，请移除参考素材和不支持的参数。')
    }
    const fps = Number(params.fps ?? visual.fps)
    const seconds = Number(params.durationSec ?? visual.durationSec)
    const frames = fps * seconds
    if (!Number.isSafeInteger(frames) || frames < 2 || visual.maxFrames !== undefined && frames > visual.maxFrames) {
      throw new VideoGenerationError('video_invalid_parameters', '请调整时长或帧率，总帧数须为 2 至 ' + visual.maxFrames + ' 的整数。')
    }
    const aspect = String(params.aspectRatio ?? visual.ratios?.[0])
    if (!visual.ratios?.includes(aspect) || params.resolution && params.resolution !== visual.resolution) {
      throw new VideoGenerationError('video_invalid_parameters', '当前模型支持 ' + visual.resolution + '，画幅可选 ' + visual.ratios?.join('、') + '。')
    }
    Object.assign(params, { fps, durationSec: seconds, aspectRatio: aspect, resolution: visual.resolution })
  }
  const google = googleVideoProtocol(channelId, model ?? '')
  const recorded = { ...params }
  if (google) delete recorded.fps
  if (google === 'omni') delete recorded.generateAudio
  if (channelId === 'meta_muse') recorded.generateAudio = true
  if ((channelId === 'volcengine' || google === 'omni') && typeof params.resolution === 'string') {
    recorded.resolution = params.resolution.toLowerCase()
  }
  hooks?.lifecycle.prepared?.(plan.record(recorded, Object.keys(files)))
  if (channelId.startsWith('plugin:')) return callModalityProvider({ kind: 'video', channelId, args: params, files, signal, beforeSubmit },
    async (metadata, file) => {
      if (!file) throw new Error('视频文件不可用。')
      return consume({ ...file, ...(typeof metadata.width === 'number' && { width: metadata.width }), ...(typeof metadata.height === 'number' && { height: metadata.height }),
        ...(typeof metadata.revisedPrompt === 'string' && { revisedPrompt: metadata.revisedPrompt }), ...(typeof metadata.durationSec === 'number' && { durationSec: metadata.durationSec }) })
    })
  const response = await requestVideo({ channelId, params, files, config, fetchImpl, signal, lifecycle: hooks?.lifecycle })
  // Keep the original plugin estimate separate from the duration recorded by a tracked submission.
  const durationSec = response.durationSec ?? (!hooks && typeof params.durationSec === 'number' && params.durationSec > 0 ? params.durationSec : undefined)
  return receiveGeneratedFile({ ...response, durationSec }, signal, consume, 'video', hooks?.stage)
}

export async function generateVideoArtifact(
  args: VideoArgs, sessionId: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort,
  signal: AbortSignal, readOnly: boolean, options: VideoInvocationOptions = {},
) {
  signal.throwIfAborted()
  return generateTrackedMedia({
    kind: 'video', output: args.saveToPath,
    inputs: videoInputs(args),
    resolve: resolveVideoRoute, generate: withGeneratedVideo,
  }, args, sessionId, context, authority, signal, readOnly, options)
}
