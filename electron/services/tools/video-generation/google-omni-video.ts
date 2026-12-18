// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { isExtensionRecord } from '../../extensions/extension-validation'
import type { ResolvedGoogleGenerateContentEndpoint } from '../../providers/google-generate-content/endpoint'
import { VideoGenerationError } from './video-lifecycle'
import { readVideoJob, taskId, type VideoRequest, type VideoResponse } from './video-request'

type Read = (url: string, body?: unknown) => Promise<Response>

// https://aistudio.google.com/docs/omni
// https://docs.cloud.google.com/gemini/platform/models/video/generate-videos-from-text
async function omniRequestBody({ params, files, signal }: VideoRequest, endpoint: ResolvedGoogleGenerateContentEndpoint) {
  const { firstFrame, lastFrame, ...references } = files
  const refs = Object.values(references)
  const { durationSec, aspectRatio } = params
  if (lastFrame && !firstFrame || firstFrame && refs.length || refs.length > 6) {
    throw new VideoGenerationError('video_invalid_media', 'Omni 支持首帧、首尾帧或最多 6 张参考图，请选择其中一种。')
  }
  if (durationSec !== undefined && (typeof durationSec !== 'number' || !Number.isInteger(durationSec)
    || durationSec < 3 || durationSec > (lastFrame ? 10 : 15))) {
    throw new VideoGenerationError('video_parameters_invalid', lastFrame ? 'Omni 首尾帧时长应为 3 至 10 整秒。' : 'Omni 时长应为 3 至 15 整秒。')
  }
  const resolution = typeof params.resolution === 'string' ? params.resolution.toLowerCase() : params.resolution
  if (resolution !== undefined && (typeof resolution !== 'string' || !['360p', '720p', '1080p', '4k'].includes(resolution))
    || aspectRatio !== undefined && aspectRatio !== '16:9' && aspectRatio !== '9:16') {
    throw new VideoGenerationError('video_parameters_invalid', '请检查 Omni 视频比例和分辨率。')
  }
  if (params.generateAudio === false || params.seed !== undefined || params.fps !== undefined || params.negativePrompt) {
    throw new VideoGenerationError('video_parameters_invalid', 'Omni 不支持关闭原生音频、指定种子、帧率或负面提示词。')
  }

  const parts: Record<string, unknown>[] = []
  for (const filename of [firstFrame, lastFrame, ...refs]) {
    if (!filename) continue
    const data = await fs.readFile(filename, { encoding: 'base64', signal })
    parts.push({ type: 'image', mime_type: inferPreviewMimeTypeFromPath(filename), data })
  }
  parts.push({ type: 'text', text: params.prompt })
  const task = firstFrame ? 'image_to_video' : refs.length ? 'reference_to_video' : 'text_to_video'
  // Vertex needs a user-specified GCS bucket for URI delivery. Developer API
  // can host high-resolution results itself, avoiding its inline size limit.
  const delivery = !endpoint.isVertex && (resolution === '1080p' || resolution === '4k') ? 'uri' : 'inline'
  const format = { type: 'video', delivery, aspect_ratio: aspectRatio, resolution,
    duration: durationSec === undefined ? undefined : String(durationSec) + 's' }
  return {
    model: endpoint.model, background: true, store: true, stream: false, input: parts,
    response_format: endpoint.isVertex ? [format] : format,
    generation_config: { video_config: { task } },
  }
}

function videoOutput(job: Record<string, unknown>) {
  if (!Array.isArray(job.steps)) return
  for (const step of job.steps) {
    if (!isExtensionRecord(step) || step.type !== 'model_output' || !Array.isArray(step.content)) continue
    for (const part of step.content) {
      if (isExtensionRecord(part) && part.type === 'video' && part.mime_type === 'video/mp4') return part
    }
  }
}

function usageOf(raw: unknown) {
  if (!isExtensionRecord(raw)) return
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  const usage = {
    ...(count(raw.total_tokens) && { totalTokens: raw.total_tokens }),
    ...(count(raw.total_output_tokens) && { completionTokens: raw.total_output_tokens }),
  }
  if (Object.keys(usage).length) return usage
}

// Rebuild both Files API requests from a trusted base and a single file ID.
// Never pass an API key to an output URL or persist a signed URL.
function fileResource(base: string, uri: unknown) {
  if (typeof uri !== 'string') return
  const path = uri.startsWith(base + '/') ? uri.slice(base.length + 1) : uri
  const match = /^files\/([\w-]+)(?::download(?:\?alt=media)?)?$/u.exec(path)
  return match ? base + '/files/' + match[1] : undefined
}

export async function requestOmniVideo(
  input: VideoRequest, endpoint: ResolvedGoogleGenerateContentEndpoint, identity: string, read: Read, credentialId: string,
): Promise<VideoResponse> {
  const { signal, lifecycle } = input
  const url = endpoint.interactionsUrl
  let id: string
  let job: Record<string, unknown>
  if (lifecycle?.resume) {
    id = taskId(lifecycle.resume.id)
    job = await readVideoJob(await read(url + '/' + id))
  } else {
    const body = await omniRequestBody(input, endpoint)
    signal.throwIfAborted()
    await lifecycle?.authorizeSubmission?.(url, credentialId)
    signal.throwIfAborted()
    lifecycle?.submitting(identity)
    job = await readVideoJob(await read(url, body))
    id = taskId(job.id)
    lifecycle?.accepted(id, identity)
    if (job.status === undefined) job = await readVideoJob(await read(url + '/' + id))
  }
  for (;;) {
    if (job.id !== id) throw new Error('视频任务编号不匹配。')
    if (job.status === 'completed') break
    if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'expired') {
      lifecycle?.settled(job.status)
      throw new Error('视频生成未完成。')
    }
    if (job.status !== 'in_progress' && job.status !== 'queued') throw new Error('无法确认视频任务状态。')
    lifecycle?.progress(job.status === 'queued' ? 'queued' : 'generating')
    await delay(1500, undefined, { signal })
    job = await readVideoJob(await read(url + '/' + id))
  }

  lifecycle?.progress('receiving')
  const part = videoOutput(job)
  const usage = usageOf(job.usage)
  const result = usage ? { usage } : {}
  if (typeof part?.data === 'string' && part.data) {
    const response = new Response(Buffer.from(part.data, 'base64'), { headers: { 'content-type': 'video/mp4' } })
    return { ...result, response }
  }
  const file = !endpoint.isVertex && fileResource(endpoint.canonicalEndpoint, part?.uri)
  if (!file) {
    lifecycle?.settled('failed')
    throw new Error(part?.uri ? '视频下载地址不可用。' : '视频结果不可用。')
  }
  for (;;) {
    const { state } = await readVideoJob(await read(file))
    if (state === 'ACTIVE') return { ...result, response: await read(file + ':download?alt=media') }
    if (state === 'FAILED') {
      lifecycle?.settled('failed')
      throw new Error('视频处理失败。')
    }
    if (state !== 'PROCESSING') throw new Error('无法确认视频文件状态。')
    await delay(5000, undefined, { signal })
  }
}
