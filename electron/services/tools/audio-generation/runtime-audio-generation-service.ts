// SPDX-License-Identifier: MPL-2.0
import { localAudioProfile } from '@shared/contracts/localModelCatalog'
import { randomInt } from 'node:crypto'
import { VOLCENGINE_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { isOfficialArkEndpoint } from '@shared/providers/capabilities/volcengine'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { isExtensionRecord } from '../../extensions/extension-validation'
import { reservationError } from '../../providers/local/model-scheduler'
import { ensureGenerationService, requestManagedGeneration } from '../../providers/local/generation-service'
import { restrictLoopbackFetch } from '../../providers/protocol/host-fetch'
import { prepareGeneration } from '../generation-parameters'
import { isLocalModalityEndpoint } from '../modality-provider-credentials'
import { createPinnedHttpFetch, defaultRemoteMcpDnsResolver } from '../mcp/mcp-remote-http'
import { generateTrackedMedia } from '../video-generation/tracked-media-generation'
import type { VideoInvocationOptions } from '../video-generation/video-execution'
import { VideoGenerationError } from '../video-generation/video-lifecycle'
import { bindVideoCredential, type VideoRequest } from '../video-generation/video-request'
import { requestComfyGeneration } from '../video-generation/video-transport'
import { receiveGeneratedFile } from '../video-generation/video-storage'
import { resolveAudioRoute, supportsDuration } from './audio-routing'

type Args = Readonly<Record<string, unknown>>
const fields = new Set(['kind', 'prompt', 'durationSec', 'seed', 'steps', 'channelId', 'model', 'title', 'saveToPath', 'delivery'])
const invalid = (message: string): never => { throw new VideoGenerationError('audio_invalid_parameters', message) }

export function validateAudioArgs(args: Args) {
  if (Object.keys(args).some(key => !fields.has(key)) || typeof args.prompt !== 'string' || !args.prompt.trim()
    || typeof args.kind !== 'string' || !['sfx', 'ambience', 'instrumental'].includes(args.kind)
    || ['channelId', 'model', 'title'].some(key => args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim()))
    || args.delivery !== undefined && args.delivery !== 'auto' && args.delivery !== 'file_only') {
    return invalid('请检查音频类型、描述和生成选项。')
  }
  if (args.saveToPath !== undefined && (typeof args.saveToPath !== 'string' || !/\.wav$/iu.test(args.saveToPath))) {
    return invalid('音频文件名应以 .wav 结尾。')
  }
  const seconds = args.durationSec
  if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)) {
    return invalid('音频时长应为正数。')
  }
  return { prompt: args.prompt.trim(), kind: args.kind, durationSec: seconds }
}

// Only the first-party Ark origin receives a key. Signed media URLs use a separate public HTTPS transport.
async function requestAudio(input: VideoRequest) {
  const { params, signal, config, channelId, lifecycle, fetchImpl } = input
  const ark = channelId === 'volcengine'
  const settings = config.providers[channelId]?.localRuntime
  const managed = settings?.managedPackage
  if (managed && !ark) {
    signal.throwIfAborted()
    lifecycle?.submitting(managed)
    lifecycle?.progress('generating')
    try {
      const bytes = await requestManagedGeneration(channelId, config.providers[channelId]?.baseUrl, settings, params, signal)
      lifecycle?.progress('receiving')
      return { response: new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } }) }
    } catch (error) {
      signal.throwIfAborted()
      const issue = reservationError(error)
      if (issue) throw new VideoGenerationError(issue.code, issue.message)
      const reason = error instanceof Error ? error.message : ''
      if (reason === 'model_not_installed') throw new VideoGenerationError(reason, '请先在本地模型中安装模型或导入权重。')
      if (reason === 'local_generation_busy') throw new VideoGenerationError(reason, '本地模型正在执行其他任务。')
      throw new VideoGenerationError('audio_worker_failed', '本地音效生成失败，请检查模型文件和显存。')
    }
  }
  const key = bindVideoCredential(input, 'audio', url => ark
    ? isOfficialArkEndpoint(url) ? { base: VOLCENGINE_DEFAULT_BASE_URL } : null
    : url && isLocalModalityEndpoint(url) ? { base: url.replace(/\/+$/u, '') } : null)
  if (!ark) await ensureGenerationService(channelId, signal, config.providers[channelId]?.baseUrl)
  const endpoint = key.endpoint.base + (ark ? '/contents/generations' : '/audio/generations')
  const send = restrictLoopbackFetch(key.endpoint.base, fetchImpl)
  const headers = { 'Content-Type': 'application/json', ...(key.apiKey && { Authorization: 'Bearer ' + key.apiKey }) }
  signal.throwIfAborted()
  lifecycle?.submitting(key.identity)
  lifecycle?.progress('generating')
  const response = await send(endpoint, { method: 'POST', body: JSON.stringify(params), headers, signal, redirect: 'error', credentials: 'omit' })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status < 500) lifecycle?.settled('failed')
    throw new VideoGenerationError('audio_http_error', '音频服务返回 HTTP ' + response.status + '，请核对服务状态后再试。')
  }
  lifecycle?.progress('receiving')
  if (!ark) return { response }
  const result: unknown = await response.json()
  if (!isExtensionRecord(result) || result.error || !isExtensionRecord(result.content) || !Array.isArray(result.content.audios)
    || result.content.audios.length !== 1 || typeof result.content.audios[0]?.url !== 'string') {
    lifecycle?.settled('failed')
    throw new VideoGenerationError('audio_missing_result', '方舟未返回音频，请核对请求记录。')
  }
  const durationMs = isExtensionRecord(result.usage) ? result.usage.duration_ms : undefined
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) lifecycle?.metered?.({ durationMs })
  try {
    const url = new URL(result.content.audios[0].url)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('audio_download_url')
    const download = createPinnedHttpFetch(defaultRemoteMcpDnsResolver)
    const file = await download(url, { signal, redirect: 'error', credentials: 'omit' })
    if (file.ok) return { response: file }
    await file.body?.cancel()
  } catch {
    signal.throwIfAborted()
  }
  throw new VideoGenerationError('audio_download_failed', '方舟已生成音频，但下载失败。请核对渠道记录，避免重复计费。')
}

export async function generateAudioArtifact(
  args: Args, sessionId: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort,
  signal: AbortSignal, readOnly: boolean, options: VideoInvocationOptions = {},
) {
  const { prompt, kind, durationSec } = validateAudioArgs(args)
  return generateTrackedMedia({
    kind: 'audio', output: args.saveToPath, inputs: {}, resolve: resolveAudioRoute,
    async generate(bound, files, signal, consume, config, fetchImpl, _beforeSubmit, hooks) {
      const channelId = String(bound.channelId)
      const model = String(bound.model)
      const local = config.providers[channelId]?.localRuntime?.generationModels?.[model]
      const plan = prepareGeneration(config, 'audio', channelId, model, args, local, hooks.generationContext)
      const submit = (params: VideoRequest['params']) => requestAudio({ config, channelId, params, files, fetchImpl, signal, lifecycle: hooks.lifecycle })
      let result
      if (channelId === 'volcengine') {
        if (args.seed !== undefined || args.steps !== undefined) return invalid('当前渠道不支持采样步数和种子。')
        if (durationSec !== undefined && (durationSec < 0.1 || durationSec > 360)) return invalid('方舟音频时长应在 0.1–360 秒之间。')
        const instruction = kind === 'instrumental' ? '纯器乐配乐，无人声。' : kind === 'ambience' ? '环境声，无对白、无音乐。' : '独立音效，无对白、无音乐。'
        const text = instruction + (durationSec ? '总时长约 ' + durationSec + ' 秒。' : '') + prompt
        if (Array.from(text).length > 10000) return invalid('方舟音频描述含时长与类型要求最多 10000 字符。')
        hooks.lifecycle.prepared?.(plan.record({ kind, durationSec }, []))
        result = await submit({ model, content: [{ type: 'text', text }], output_format: 'wav', audio_config: { sample_rate: 48000 } })
      } else {
        const settings = config.providers[channelId]?.localRuntime
        const profile = localAudioProfile(settings, model)
        const seconds = durationSec ?? profile.defaultSeconds
        const steps = args.steps === undefined ? profile.defaultSteps : args.steps
        const workflow = local?.media?.protocol === 'comfyui' ? local.media : undefined
        const seed = args.seed === undefined ? local?.seed ?? (!workflow || Object.hasOwn(workflow.bindings, 'seed')
          ? randomInt(0x80000000) : undefined) : args.seed
        if (seconds !== undefined && !supportsDuration(profile, seconds)) {
          return invalid('请按当前音频模型支持的时长范围和精度设置秒数。')
        }
        if (steps !== undefined && (typeof steps !== 'number' || !Number.isSafeInteger(steps) || steps < 1
          || profile.steps && !profile.steps.includes(steps))) return invalid('请按当前音频模型支持的采样步数设置，或留空。')
        if (seed !== undefined && (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0
          || profile.maxSeed !== undefined && seed > profile.maxSeed)) {
          return invalid('种子应为 0–' + (profile.maxSeed ?? Number.MAX_SAFE_INTEGER) + ' 的整数。')
        }
        hooks.lifecycle.prepared?.(plan.record({ kind, durationSec: seconds, steps, seed }, []))
        const sampling = { ...(seed !== undefined && { seed }), ...(steps !== undefined && { steps }) }
        if (workflow) {
          // Audio kind selects the registered model. A graph can additionally expose it as a scalar.
          const params = { model, prompt, ...sampling, ...(seconds !== undefined && { durationSec: seconds }),
            ...(Object.hasOwn(workflow.bindings, 'kind') && { kind }) }
          result = await requestComfyGeneration({ config, channelId, params, files, fetchImpl, signal, lifecycle: hooks.lifecycle }, 'audio')
        } else {
          result = await submit({ model, kind, prompt, ...sampling, ...(seconds !== undefined && { seconds }) })
        }
      }
      return receiveGeneratedFile(result, signal, consume, 'audio', hooks.stage)
    },
  }, args, sessionId, context, authority, signal, readOnly, options)
}
