// SPDX-License-Identifier: MPL-2.0
import { openAsBlob, promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { classifyModalityEndpoint, googleVideoProtocol } from '@shared/contracts/modalityRouting'
import { META_VIDEO } from '@shared/providers/capabilities/meta'
import { classifyVoiceChannelEndpoint } from '@shared/contracts/voiceRouting'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { isExtensionRecord } from '../../extensions/extension-validation'
import { createGoogleVertexFetch } from '../../providers/auth/google-vertex-auth'
import { resolveGoogleGenerateContentEndpoint } from '../../providers/google-generate-content/endpoint'
import { reservationError } from '../../providers/local/model-scheduler'
import { ensureGenerationService, requestManagedGeneration } from '../../providers/local/generation-service'
import { restrictLoopbackFetch } from '../../providers/protocol/host-fetch'
import { isLocalModalityEndpoint } from '../modality-provider-credentials'
import { VideoGenerationError } from './video-lifecycle'
import { videoInputKind, videoInputMime } from './video-inputs'
import { requestArkVideo } from './ark-video'
import { requestOmniVideo } from './google-omni-video'
import {
  bindVideoCredential, readVideoJob, sendVideoRequest, taskId, type VideoRequest, type VideoResponse,
} from './video-request'

function operationName(name: unknown) {
  if (typeof name !== 'string' || !/^[\w./-]+$/.test(name)
    || name.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('视频任务标识无效。')
  }
  return name
}

async function veoRequestBody({ params, files, signal }: VideoRequest) {
  const instance: Record<string, unknown> = { prompt: params.prompt }
  const references = []
  for (const [key, filename] of Object.entries(files)) {
    const image = {
      bytesBase64Encoded: await fs.readFile(filename, { encoding: 'base64', signal }),
      mimeType: inferPreviewMimeTypeFromPath(filename),
    }
    if (key === 'firstFrame') instance.image = image
    else if (key === 'lastFrame') instance.lastFrame = image
    else references.push({ image, referenceType: 'asset' })
  }
  if (references.length) instance.referenceImages = references
  const parameters = {
    aspectRatio: params.aspectRatio, durationSeconds: params.durationSec, negativePrompt: params.negativePrompt,
    resolution: params.resolution, generateAudio: params.generateAudio, seed: params.seed,
  }
  return { instances: [instance], parameters }
}

async function requestGoogleVideo(input: VideoRequest): Promise<VideoResponse> {
  const { channelId, signal, params, lifecycle, fetchImpl } = input
  const model = params.model
  if (typeof model !== 'string' || !model.trim()) throw new Error('请指定视频模型。')
  // Already accepted Developer API operations may only be queried, never created again.
  const legacyVeo = lifecycle?.resume && channelId === 'google' && /^(?:(?:models|google)\/)?veo-[\w.-]+$/u.test(model)
  const protocol = legacyVeo ? 'veo' : googleVideoProtocol(channelId, model)
  if (!protocol) throw new Error('当前 Google 渠道不支持此视频模型。')
  const key = bindVideoCredential(input, protocol, url => {
    const entry = classifyVoiceChannelEndpoint(channelId, url)
    if (entry.protocol === 'invalid' || entry.protocol === 'unconfigured') return null
    return resolveGoogleGenerateContentEndpoint({ provider: channelId, model, baseUrl: url })
  })
  const endpoint = key.endpoint
  const send = endpoint.isVertex
    ? createGoogleVertexFetch(key.apiKey, endpoint.canonicalEndpoint, fetchImpl)
    : restrictLoopbackFetch(endpoint.canonicalEndpoint, fetchImpl)
  const headers = { 'Content-Type': 'application/json', ...(!endpoint.isVertex && key.apiKey && { 'x-goog-api-key': key.apiKey }) }
  const read = (url: string, body?: unknown) => sendVideoRequest(send, url, {
    headers, signal, ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
  })
  if (protocol === 'omni') return requestOmniVideo(input, endpoint, key.identity, read, key.credentialId)

  const nativeUrl = endpoint.generateUrl.replace(/:generateContent$/u, '')
  const modelUrl = endpoint.isVertex ? nativeUrl.replace('/v1beta1/projects/', '/v1/projects/') : nativeUrl
  const json = async (url: string, body?: unknown) => readVideoJob(await read(url, body))

  let name: string
  let job: Record<string, unknown> | undefined
  if (lifecycle?.resume) {
    name = operationName(lifecycle.resume.id)
  } else {
    const body = await veoRequestBody(input)
    signal.throwIfAborted()
    await lifecycle?.authorizeSubmission?.(modelUrl + ':predictLongRunning', key.credentialId)
    signal.throwIfAborted()
    lifecycle?.submitting(key.identity)
    job = await json(modelUrl + ':predictLongRunning', body)
    name = operationName(job.name)
    lifecycle?.accepted(name, key.identity)
  }
  while (!job?.done && !job?.error) {
    lifecycle?.progress('generating')
    if (job) await delay(1500, undefined, { signal })
    job = endpoint.isVertex
      ? await json(modelUrl + ':fetchPredictOperation', { operationName: name })
      : await json(endpoint.canonicalEndpoint + '/' + name)
    if (job.name !== undefined && job.name !== name) throw new Error('视频任务编号不匹配。')
    if (!job.name && job.done === undefined && !job.error) throw new Error('视频任务回执无效。')
  }
  if (job.error) {
    lifecycle?.settled('failed')
    throw new Error('视频生成失败。')
  }
  const result = job.response
  if (job.done !== true || !isExtensionRecord(result)) throw new Error('视频结果不可用。')
  const generated = isExtensionRecord(result.generateVideoResponse) && result.generateVideoResponse.generatedSamples
  const item = Array.isArray(result.videos) ? result.videos[0] : Array.isArray(generated) && generated[0]?.video
  if (!isExtensionRecord(item)) throw new Error('视频结果不可用。')
  lifecycle?.progress('receiving')
  if (typeof item.bytesBase64Encoded === 'string') {
    return { response: new Response(Buffer.from(item.bytesBase64Encoded, 'base64'), { headers: { 'content-type': 'video/mp4' } }) }
  }
  const target = typeof item.uri === 'string' && URL.canParse(item.uri) ? new URL(item.uri) : null
  if (!target || target.origin !== new URL(endpoint.canonicalEndpoint).origin || target.username || target.password) {
    throw new Error('视频下载地址不可用。')
  }
  return { response: await sendVideoRequest(send, target.href, { signal, headers }) }
}

// https://dev.meta.ai/docs/muse-video
async function metaVideoBody({ params, files, signal }: VideoRequest) {
  const { model, durationSec: duration = 10, aspectRatio: ratio = '16:9', resolution = '720p' } = params
  if (model !== META_VIDEO || typeof duration !== 'number' || !Number.isInteger(duration) || duration < 4 || duration > 30
    || typeof ratio !== 'string' || !['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'].includes(ratio)
    || typeof resolution !== 'string' || resolution.toLowerCase() !== '720p') {
    throw new VideoGenerationError('video_invalid_parameters', 'Muse Video 2 支持 4 至 30 秒的整数时长、720p 和指定画幅。')
  }
  if (params.negativePrompt !== undefined || params.seed !== undefined || params.fps !== undefined || params.generateAudio === false) {
    throw new VideoGenerationError('video_invalid_parameters', 'Muse Video 2 自带音频，不支持负向提示、种子、帧率或关闭音频。')
  }
  // Each media type has its own one-based tag sequence. A continuation is not a reference slot.
  const entries = Object.entries(files)
  const images = entries.filter(([name]) => videoInputKind(name) === 'image')
  const videos = entries.filter(([name]) => videoInputKind(name) === 'video' && name !== 'previousVideo')
  const audios = entries.filter(([name]) => videoInputKind(name) === 'audio')
  if (images.length > 20 || videos.length > 5 || audios.length > 5) {
    throw new VideoGenerationError('video_invalid_media', 'Muse Video 2 最多接受 20 张参考图、5 段参考视频和 5 段参考音频。')
  }
  let audioBytes = 0
  for (const [, file] of audios) audioBytes += (await fs.stat(file)).size
  if (audioBytes > 128 * 1024 * 1024) throw new VideoGenerationError('video_invalid_media', 'Muse Video 2 的参考音频合计不能超过 128 MiB。')
  const encode = async (name: string, file: string) => {
    const mime = videoInputMime(name, file)
    return 'data:' + mime + ';base64,' + await fs.readFile(file, { encoding: 'base64', signal })
  }
  const referenceImages = [], referenceVideos = [], referenceAudios = [], hints = []
  for (const [name, file] of images) {
    if (!/^(?:firstFrame|lastFrame|reference\d+)$/u.test(name)) throw new Error('不支持的参考素材。')
    referenceImages.push({ image_url: await encode(name, file) })
    if (name === 'firstFrame' || name === 'lastFrame') {
      hints.push('Use @Image' + referenceImages.length + ' as the ' + (name === 'firstFrame' ? 'first' : 'last') + ' frame.')
    }
  }
  for (const [name, file] of videos) referenceVideos.push({ video_url: await encode(name, file) })
  for (const [name, file] of audios) referenceAudios.push({ audio_url: await encode(name, file) })
  return JSON.stringify({
    model, duration, ratio, resolution: '720p', prompt: [params.prompt, ...hints].join('\n'),
    ...(referenceImages.length && { reference_images: referenceImages }),
    ...(referenceVideos.length && { reference_videos: referenceVideos }),
    ...(referenceAudios.length && { reference_audios: referenceAudios }),
    ...(files.previousVideo && { previous_video: { video_url: await encode('previousVideo', files.previousVideo) } }),
  })
}

export async function requestCompatibleMedia(input: VideoRequest, kind: 'video' | 'model3d'): Promise<VideoResponse> {
  const { channelId, config, files, signal, params, lifecycle } = input
  const local = isLocalModalityEndpoint(config.providers[channelId]?.baseUrl)
  const scene = kind === 'model3d'
  if (scene && !local) throw new Error('本地 3D 模型需要本机端点。')
  const runtime = config.providers[channelId]?.localRuntime
  if (local && runtime?.managedPackage) {
    const endpoint = config.providers[channelId]?.baseUrl
    if (lifecycle?.resume || typeof endpoint !== 'string') throw new Error('local_endpoint_changed')
    signal.throwIfAborted()
    await lifecycle?.authorizeSubmission?.(endpoint, 'loopback')
    signal.throwIfAborted()
    lifecycle?.submitting(runtime.managedPackage)
    lifecycle?.progress('generating')
    const bytes = await requestManagedGeneration(channelId, endpoint, runtime, { ...params, files }, signal).catch(error => {
      lifecycle?.settled(signal.aborted ? 'cancelled' : 'failed')
      signal.throwIfAborted()
      const issue = reservationError(error)
      if (issue) throw new VideoGenerationError(issue.code, issue.message)
      if (error instanceof Error && error.message === 'local_generation_busy') {
        throw new VideoGenerationError('local_generation_busy', '本地模型正在执行其他任务。')
      }
      throw new VideoGenerationError(kind + '_worker_failed', '本地推理进程未返回成品，请检查模型文件、运行环境和显存。')
    })
    lifecycle?.progress('receiving')
    return { response: new Response(bytes, { headers: { 'Content-Type': scene ? 'model/gltf-binary' : 'video/mp4' } }),
      ...(!scene && typeof params.durationSec === 'number' && { durationSec: params.durationSec }) }
  }
  const meta = channelId === 'meta_muse' && !scene
  const key = bindVideoCredential(input, scene ? 'local-model3d' : meta ? 'meta-videos' : 'openai-videos', url => {
    const endpoint = classifyModalityEndpoint(channelId, url)
    if (meta && endpoint.protocol !== 'meta_official') return null
    const base = endpoint.openAiBaseUrl
    if (!base || (local && !isLocalModalityEndpoint(base))) return null
    return { base }
  })
  const headers: Record<string, string> = key.apiKey ? { Authorization: 'Bearer ' + key.apiKey } : {}
  const channel = config.providers[channelId]
  if (channel?.localRuntime?.engine === 'generation') {
    await ensureGenerationService(channelId, signal, channel.baseUrl)
  }
  const url = key.endpoint.base + (scene ? '/models/3d/generations' : '/videos')
  const send = restrictLoopbackFetch(key.endpoint.base, input.fetchImpl)
  const read = (target: string) => sendVideoRequest(send, target, { headers, signal })
  let id: string
  let job: Record<string, unknown> | undefined
  if (lifecycle?.resume) {
    id = taskId(lifecycle.resume.id)
  } else {
    let body: string | FormData
    if (meta) {
      body = await metaVideoBody(input)
    } else {
      const form = new FormData()
      const names: Record<string, string> = {
        durationSec: 'seconds', resolution: 'size', generateAudio: 'generate_audio',
        aspectRatio: 'aspect_ratio', negativePrompt: 'negative_prompt',
      }
      for (const [name, value] of Object.entries(params)) form.append(names[name] ?? name, String(value))
      for (const [name, filename] of Object.entries(files)) {
        const blob = await openAsBlob(filename, { type: inferPreviewMimeTypeFromPath(filename) })
        form.append(name === 'firstFrame' ? 'input_reference' : name, blob, path.basename(filename))
      }
      body = form
    }
    signal.throwIfAborted()
    await lifecycle?.authorizeSubmission?.(url, key.credentialId)
    signal.throwIfAborted()
    lifecycle?.submitting(key.identity)
    const response = await sendVideoRequest(send, url, {
      method: 'POST', headers: meta ? { ...headers, 'Content-Type': 'application/json' } : headers, signal, body,
    }, status => {
      // Only a definite rejection of the create request settles the job. Never retry uncertain submissions.
      if (!meta || ![400, 401, 402, 403, 404, 413, 415, 422, 429].includes(status)) return
      lifecycle?.settled('failed')
      throw new VideoGenerationError('video_submission_rejected', 'Meta 未接受视频任务（HTTP ' + status + '）。')
    })
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (scene ? type === 'model/gltf-binary' || type === 'application/octet-stream' : type?.startsWith('video/')) {
      lifecycle?.progress('receiving')
      return { response }
    }
    job = await readVideoJob(response)
    id = taskId(job.id)
    lifecycle?.accepted(id, key.identity)
  }

  const jobUrl = url + '/' + encodeURIComponent(id)
  // Some relays acknowledge creation with only an ID. A query, unlike that first receipt, must have a state.
  if (!job || job.status === undefined) job = await readVideoJob(await read(jobUrl))
  for (;;) {
    if (job.id !== undefined && job.id !== id) throw new Error(scene ? '3D 任务编号不匹配。' : '视频任务编号不匹配。')
    if (job.status === 'completed') {
      lifecycle?.progress('receiving')
      const seconds = typeof job.seconds === 'string' || typeof job.seconds === 'number' ? Number(job.seconds) : undefined
      return { response: await read(jobUrl + '/content'), ...(meta && seconds !== undefined && Number.isInteger(seconds) && seconds > 0 && { durationSec: seconds }) }
    }
    if (job.status === 'failed' || job.status === 'expired' || job.status === 'cancelled' || job.status === 'canceled') {
      lifecycle?.settled(job.status === 'canceled' ? 'cancelled' : job.status)
      throw new Error(scene ? '3D 生成未完成。' : '视频生成未完成。')
    }
    if (typeof job.status !== 'string' || !['queued', 'pending', 'in_progress', 'processing', 'running'].includes(job.status)) {
      throw new Error(scene ? '无法确认 3D 任务状态。' : '无法确认视频任务状态。')
    }
    const queued = job.status === 'queued' || job.status === 'pending'
    const percent = typeof job.progress === 'number' && job.progress >= 0 && job.progress <= 100 ? job.progress : undefined
    lifecycle?.progress(queued ? 'queued' : 'generating', percent)
    await delay(meta ? 10_000 : 1500, undefined, { signal })
    job = await readVideoJob(await read(jobUrl))
  }
}

export async function requestVideo(input: VideoRequest): Promise<VideoResponse> {
  input.signal.throwIfAborted()
  if (input.channelId !== 'meta_muse' && Object.keys(input.files).some(name => videoInputKind(name) !== 'image')) {
    throw new Error('当前视频渠道不支持参考音视频或视频续拍。')
  }
  if (input.channelId === 'volcengine') return requestArkVideo(input)
  if (!input.lifecycle?.resume && input.params.durationSec === -1) throw new Error('当前视频协议不支持自动时长。')
  if (input.channelId === 'google' || input.channelId === 'google-vertex') return requestGoogleVideo(input)
  return requestCompatibleMedia(input, 'video')
}
