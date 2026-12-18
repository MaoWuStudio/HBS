// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { isOfficialArkEndpoint } from '@shared/providers/capabilities/volcengine'
import { VOLCENGINE_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { VideoGenerationError } from './video-lifecycle'
import type { AppConfig } from '../../config/config-store'
import { isExtensionRecord } from '../../extensions/extension-validation'
import { allowsModalityKeyFailover } from '../modality-provider-credentials'
import {
  bindVideoCredential, readVideoJob, sendVideoRequest, taskId, videoCredentials,
  type VideoRequest, type VideoResponse,
} from './video-request'

const taskRoot = VOLCENGINE_DEFAULT_BASE_URL + '/contents/generations/tasks'

export function hasArkVideoCredentials(config: AppConfig): boolean {
  const provider = config.providers.volcengine
  if (!provider) return false
  const fixed = !allowsModalityKeyFailover(provider) && provider.activeApiKeyId
  for (const key of videoCredentials(config, 'volcengine')) {
    if ((!fixed || fixed === key.credentialId) && key.apiKey && isOfficialArkEndpoint(key.effectiveBaseUrl)) return true
  }
  return false
}

// https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh
// Endpoint IDs need not expose the underlying model. Apply version constraints only for known families.
async function createBody({ params, files, signal }: VideoRequest) {
  const { model, prompt, durationSec, aspectRatio, generateAudio, seed } = params
  if (typeof model !== 'string' || !model.trim() || typeof prompt !== 'string' || !prompt.trim()) {
    throw new VideoGenerationError('video_parameters_invalid', '请指定方舟视频模型或接入点，并填写提示词。')
  }
  const version = /^(?:doubao-)?seedance-2[-.](0|5)(?:-(flash|mini|fast))?(?:-|$)/iu.exec(model)
  const v25 = version?.[1] === '5'
  const lite = Boolean(version?.[2])
  const entries = Object.entries(files)
  const first = files.firstFrame !== undefined
  if (files.lastFrame !== undefined && !first) throw new VideoGenerationError('video_parameters_invalid', '请同时提供视频首帧。')
  if (first && entries.some(([key]) => key !== 'firstFrame' && key !== 'lastFrame')) {
    throw new VideoGenerationError('video_parameters_invalid', '首尾帧与参考图不能同时使用。')
  }
  if (version && !first && entries.length > (v25 ? (lite ? 10 : 30) : 9)) {
    throw new VideoGenerationError('video_parameters_invalid', '参考图数量超过当前视频模型上限。')
  }
  if (aspectRatio !== undefined && (typeof aspectRatio !== 'string'
    || !['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'].includes(aspectRatio)
    || first && v25 && aspectRatio !== 'adaptive')) {
    throw new VideoGenerationError('video_parameters_invalid', '方舟视频宽高比无效，Seedance 2.5 首尾帧模式仅支持自动比例。')
  }
  const resolution = typeof params.resolution === 'string' ? params.resolution.toLowerCase() : params.resolution
  if (resolution !== undefined && (typeof resolution !== 'string'
    || !(lite ? ['480p', '720p'] : ['480p', '720p', '1080p', '4k']).includes(resolution))) {
    throw new VideoGenerationError('video_parameters_invalid', '当前视频模型不支持此分辨率。')
  }
  if (durationSec !== undefined && durationSec !== -1 && (typeof durationSec !== 'number'
    || !Number.isSafeInteger(durationSec) || durationSec <= 0
    || version && (durationSec < 4 || durationSec > (v25 ? 30 : 15)))) {
    throw new VideoGenerationError('video_parameters_invalid', '请检查方舟视频时长。')
  }
  if (params.fps !== undefined || params.negativePrompt || (version && seed !== undefined)) {
    throw new VideoGenerationError('video_parameters_invalid', '当前方舟视频协议不支持指定的帧率、负面提示词或随机种子。')
  }
  if (seed !== undefined && !Number.isSafeInteger(seed)) throw new VideoGenerationError('video_parameters_invalid', '视频随机种子必须为整数。')

  const content: Record<string, unknown>[] = [{ type: 'text', text: prompt }]
  let encodedBytes = 0
  for (const [key, filename] of entries) {
    const mime = inferPreviewMimeTypeFromPath(filename)
    const size = (await fs.stat(filename)).size
    if (size >= 30 * 1024 * 1024) throw new VideoGenerationError('video_parameters_invalid', '方舟单张图片需小于 30 MB。')
    encodedBytes += 4 * Math.ceil(size / 3)
    if (encodedBytes > 64 * 1024 * 1024) throw new VideoGenerationError('video_parameters_invalid', '方舟请求体不能超过 64 MB。')
    const data = await fs.readFile(filename, { encoding: 'base64', signal })
    const role = key === 'firstFrame' ? 'first_frame' : key === 'lastFrame' ? 'last_frame' : 'reference_image'
    content.push({ type: 'image_url', role, image_url: { url: 'data:' + mime + ';base64,' + data } })
  }
  const body = JSON.stringify({
    model, content, resolution, duration: durationSec, ratio: aspectRatio, generate_audio: generateAudio, seed,
  })
  if (Buffer.byteLength(body) > 64 * 1024 * 1024) throw new VideoGenerationError('video_parameters_invalid', '方舟请求体不能超过 64 MB。')
  return body
}

function outputUrl(job: Record<string, unknown>) {
  const value = isExtensionRecord(job.content) && job.content.video_url
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined
  const host = url?.hostname.replace(/\.+$/, '') ?? ''
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash || !host.includes('.')
    || isIP(host) || /\.(?:localhost|internal|local)$/i.test(host)) {
    throw new Error('视频下载地址不可用。')
  }
  return url.href
}

function readUsage(raw: unknown) {
  if (!isExtensionRecord(raw)) return
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  const usage = {
    ...(count(raw.total_tokens) && { totalTokens: raw.total_tokens }),
    ...(count(raw.completion_tokens) && { completionTokens: raw.completion_tokens }),
  }
  if (Object.keys(usage).length) return usage
}

export async function requestArkVideo(input: VideoRequest): Promise<VideoResponse> {
  const { fetchImpl, signal, lifecycle } = input
  const key = bindVideoCredential(input, 'ark', url => isOfficialArkEndpoint(url) ? { url: taskRoot } : null)
  if (!key.apiKey) throw new Error('方舟视频生成需要 API 密钥。')
  const headers = { Authorization: 'Bearer ' + key.apiKey, 'Content-Type': 'application/json' }
  let id: string
  if (lifecycle?.resume) {
    id = taskId(lifecycle.resume.id)
  } else {
    const body = await createBody(input)
    signal.throwIfAborted()
    await lifecycle?.authorizeSubmission?.(taskRoot, key.credentialId)
    signal.throwIfAborted()
    lifecycle?.submitting(key.identity)
    const receipt = await readVideoJob(await sendVideoRequest(fetchImpl, taskRoot, { headers, method: 'POST', body, signal }))
    id = taskId(receipt.id)
    lifecycle?.accepted(id, key.identity)
  }

  const url = taskRoot + '/' + id
  const query = async (checkSignal?: AbortSignal) => {
    const job = await readVideoJob(await sendVideoRequest(fetchImpl, url, { headers, signal: checkSignal ?? null }))
    if (job.id !== id) throw new Error('方舟视频任务编号不匹配。')
    return job
  }
  let cancellable = true
  try {
    for (;;) {
      signal.throwIfAborted()
      const job = await query(signal)
      cancellable = job.status === 'queued'
      if (job.status === 'succeeded') {
        const videoUrl = outputUrl(job)
        lifecycle?.progress('receiving')
        // The signed download URL can use a different CDN. Never forward the channel credential to it.
        const response = await sendVideoRequest(fetchImpl, videoUrl, { signal })
        const usage = readUsage(job.usage)
        return {
          response, ...(usage && { usage }),
          ...(typeof job.duration === 'number' && job.duration > 0 && { durationSec: job.duration }),
        }
      }
      if (job.status === 'failed' || job.status === 'expired' || job.status === 'cancelled') {
        lifecycle?.settled(job.status)
        throw new Error(job.status === 'expired' ? '视频任务已过期。' : job.status === 'cancelled' ? '视频任务已取消。' : '方舟视频生成失败。')
      }
      if (job.status !== 'queued' && job.status !== 'running') throw new Error('无法确认方舟视频任务状态。')
      lifecycle?.progress(job.status === 'queued' ? 'queued' : 'generating')
      await delay(1500, undefined, { signal })
    }
  } catch (error) {
    // DELETE also removes terminal records. Recheck just before cancelling a queued job, never retry the DELETE.
    if (signal.aborted && cancellable && lifecycle?.cancelRequested?.()) {
      let checked = await query().catch(() => null)
      if (checked?.status === 'queued' && lifecycle.cancelRequested()) {
        const receipt = await sendVideoRequest(fetchImpl, url, { headers, method: 'DELETE' }).catch(() => null)
        await receipt?.body?.cancel().catch(() => {})
        checked = await query().catch(() => null)
      }
      if (checked?.status === 'cancelled' || checked?.status === 'failed' || checked?.status === 'expired') {
        lifecycle.settled(checked.status)
      }
    }
    signal.throwIfAborted()
    throw error
  }
}
