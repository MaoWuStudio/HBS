// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import { HUNYUAN_3D_MODELS } from '@shared/contracts/modalityRouting'
import { validateModel3dArgs } from '@shared/tools/model3dGeneration'
import { HUNYUAN_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { isExtensionRecord } from '../../extensions/extension-validation'
import { readImageSharpMetadata } from '../../providers/assets/sharp-runtime'
import { VideoGenerationError } from '../video-generation/video-lifecycle'
import { bindVideoCredential, taskId, type VideoRequest, type VideoResponse } from '../video-generation/video-request'

function invalid(message: string): never {
  throw new VideoGenerationError('model3d_invalid_parameters', message)
}

// https://cloud.tencent.com/document/product/1823/141364 and /142355
// Local images remain inline. Only caller-supplied public URLs may be used for multiple views.
async function bodyOf({ params, files, signal }: VideoRequest) {
  const { model, prompt, mode, faceCount, pbr, textureResolution, viewUrls } = params
  if (!HUNYUAN_3D_MODELS.some(item => item.id === model)) invalid('请选择可用的混元 3D 模型。')
  if (model === 'hy-3d-3.6-flash' && textureResolution === '8k') invalid('Hy3D 3.6 Flash 仅支持 2K 或 4K 纹理。')
  if (faceCount !== undefined && (typeof faceCount !== 'number' || !Number.isInteger(faceCount)
    || faceCount < 1000 || faceCount > 2_000_000)) invalid('混元 3D 目标面数需在 1,000 到 2,000,000 之间。')
  const filename = files.sourceImage
  if (Object.keys(files).some(key => key !== 'sourceImage')) invalid('3D 参考图无效。')
  validateModel3dArgs({ ...params, sourceImage: filename })
  if (typeof prompt === 'string' && Array.from(prompt).length > 1024) invalid('混元 3D 提示词最多 1024 个字符。')
  const multi = isExtensionRecord(viewUrls) ? viewUrls : undefined
  const flash = model === 'hy-3d-3.6-flash'
  let image: string | undefined
  if (filename) {
    const limit = 6 * 1024 * 1024
    if ((await fs.stat(filename)).size > limit) invalid('混元 3D 参考图不能超过 6 MB。')
    const bytes = await fs.readFile(filename, { signal })
    if (bytes.byteLength > limit) invalid('混元 3D 参考图不能超过 6 MB。')
    const meta = await readImageSharpMetadata(bytes, signal).catch(() => {
      signal.throwIfAborted()
      return invalid('无法读取 3D 参考图。')
    })
    if (!meta.format || !['png', 'jpeg', 'webp'].includes(meta.format)
      || !meta.width || !meta.height || Math.min(meta.width, meta.height) < 128 || Math.max(meta.width, meta.height) > 5000) {
      invalid('请选择宽高均为 128 至 5000 像素的 PNG、JPEG 或 WebP 图片。')
    }
    image = bytes.toString('base64')
  }
  return JSON.stringify({
    model, prompt, image_base64: image, generate_type: mode === 'geometry' ? 'Geometry' : 'Normal',
    image_url: flash ? undefined : multi?.front,
    multi_view_images: multi && Object.entries(multi).flatMap(([view_type, view_image_url]) =>
      !flash && view_type === 'front' ? [] : [{ view_type, view_image_url }]),
    face_count: faceCount, ...(mode !== 'geometry' && { enable_pbr: pbr, tex_res: textureResolution }),
  })
}

function resultUrl(data: unknown) {
  const file: unknown = Array.isArray(data) && data.find((item: unknown) =>
    isExtensionRecord(item) && typeof item.type === 'string' && item.type.toLowerCase() === 'glb')
  const raw = isExtensionRecord(file) && file.url
  const url = typeof raw === 'string' && URL.canParse(raw) ? new URL(raw) : undefined
  const host = url?.hostname.replace(/\.+$/, '') ?? ''
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash || !host.includes('.')
    || isIP(host) || /\.(?:localhost|internal|local)$/i.test(host)) {
    throw new VideoGenerationError('model3d_invalid_result', '混元未返回可用的 GLB 下载地址。')
  }
  return url.href
}

function credits(result: Record<string, unknown>): VideoResponse['usage'] {
  const amount = result.result_credit_consumed
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return
  const raw = result.result_credit_details
  if (typeof raw === 'string') {
    try {
      const breakdown: unknown = JSON.parse(raw)
      if (isExtensionRecord(breakdown)) {
        // Retain numeric line items only, never arbitrary upstream strings.
        const creditDetails: Record<string, number> = {}
        for (const [item, cost] of Object.entries(breakdown)) {
          if (/^[a-z][a-z0-9_]*$/i.test(item) && typeof cost === 'number' && Number.isFinite(cost)) creditDetails[item] = cost
        }
        if (Object.keys(creditDetails).length) return { credits: amount, creditDetails }
      }
    } catch { /* An unparseable breakdown does not invalidate the vendor total. */ }
  }
  return { credits: amount }
}

/** TokenHub documents a 24-hour task ID lifetime. It has no bearing on a staged local file. */
export function hunyuanTaskExpired(acceptedAt: number | undefined): boolean {
  return acceptedAt !== undefined && Date.now() - acceptedAt >= 24 * 60 * 60 * 1000
}

export async function requestHunyuanModel3d(input: VideoRequest): Promise<VideoResponse> {
  const { channelId, params, lifecycle, signal, fetchImpl } = input
  signal.throwIfAborted()
  if (channelId !== 'tencent_hunyuan') invalid('请选择腾讯混元渠道。')
  const payload = lifecycle?.resume ? undefined : await bodyOf(input)
  const key = bindVideoCredential(input, 'hy3d', url => isOfficialHunyuanEndpoint(url)
    ? { base: (url?.trim() || HUNYUAN_DEFAULT_BASE_URL).replace(/\/+$/, '') } : null)
  if (!key.apiKey) invalid('混元 3D 需要 API 密钥。')
  const post = async (method: 'query' | 'submit', body: string) => {
    signal.throwIfAborted()
    const response = await fetchImpl(key.endpoint.base + '/api/3d/' + method, {
      method: 'POST', body, headers: { Authorization: 'Bearer ' + key.apiKey, 'Content-Type': 'application/json' },
      signal, redirect: 'error', credentials: 'omit',
    }).catch(() => { signal.throwIfAborted(); throw new Error('混元 3D 连接中断。') })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error('混元 3D 请求失败。')
    }
    const data: unknown = await response.json().catch(() => null)
    if (!isExtensionRecord(data)) throw new Error('混元 3D 回执无效。')
    return data
  }
  let id: string
  if (lifecycle?.resume) id = taskId(lifecycle.resume.id)
  else {
    signal.throwIfAborted()
    await lifecycle?.authorizeSubmission?.(key.endpoint.base + '/api/3d/submit', key.credentialId)
    signal.throwIfAborted()
    lifecycle?.submitting(key.identity)
    const created = await post('submit', payload!)
    id = taskId(created.id)
    lifecycle?.accepted(id, key.identity)
  }
  const acceptedAt = lifecycle?.resume?.acceptedAt ?? Date.now()
  const query = JSON.stringify({ model: params.model, id })
  // There is no cancellation action in this protocol. On abort the journal keeps the accepted ID.
  for (;;) {
    if (hunyuanTaskExpired(acceptedAt)) {
      lifecycle?.settled('expired')
      throw new VideoGenerationError('model3d_expired', '3D 任务编号已过期。')
    }
    const job = await post('query', query)
    if (job.id !== undefined && job.id !== id) throw new Error('混元 3D 任务编号不匹配。')
    if (job.status === 'failed' || job.status === 'expired' || job.status === 'cancelled') {
      lifecycle?.settled(job.status)
      throw new VideoGenerationError('model3d_' + job.status,
        job.status === 'expired' ? '3D 任务已过期。' : job.status === 'cancelled' ? '3D 任务已取消。' : '混元 3D 生成失败。')
    }
    if (job.status === 'completed') {
      const usage = credits(job)
      if (usage) lifecycle?.metered?.(usage)
      const url = resultUrl(job.data)
      lifecycle?.progress('receiving')
      signal.throwIfAborted()
      const response = await fetchImpl(url, { signal, redirect: 'error', credentials: 'omit' })
        .catch(() => { signal.throwIfAborted(); throw new Error('3D 模型下载中断。') })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error('3D 模型下载失败。')
      }
      return { response, ...(usage && { usage }) }
    }
    if (job.status !== 'queued' && job.status !== 'in_progress') throw new Error('无法确认混元 3D 任务状态。')
    lifecycle?.progress(job.status === 'queued' ? 'queued' : 'generating')
    await delay(1500, undefined, { signal })
  }
}
