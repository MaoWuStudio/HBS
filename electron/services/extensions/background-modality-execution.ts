// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { UsageOutput } from '@shared/agents/agentUsage'
import { observeAuxiliaryRun } from '../config/auxiliary-routing-settings'
import { loadConfig, registerRuntimeConfigurationListener } from '../config/config-store'
import { usageBudgetBlocked } from '../persistence/agent-usage-budget'
import { beginModalityUsage, beginUsageOperation } from '../persistence/agent-usage-observer'
import { registerProviderCredentialOwnerListener } from '../providers/auth/provider-auth-store'
import { routeStamp } from '../providers/auxiliary-models'
import { resolveProviderHostFetch } from '../providers/protocol/host-fetch'
import { runRuntimeImageGeneration } from '../tools/image-generation/runtime-image-generation-service'
import { isLocalModalityEndpoint } from '../tools/modality-provider-credentials'
import { withGeneratedModel3d } from '../tools/model3d-generation/runtime-model3d-generation-service'
import { withGeneratedVideo } from '../tools/video-generation/runtime-video-generation-service'
import { connectElectronVoiceWebSocket, synthesizeSpeech, transcribeSpeech } from '../voice/runtime-voice-service'
import { getDefaultTtsAudioCache } from '../voice/tts-audio-cache'
import { parseTranscription, transcriptionOptions } from '../voice/transcription-contract'
import { MediaToolingService } from '../workspace/media/media-tooling'
import type { CapabilityExecution } from './background-capabilities'
import { boundModalityConfig, modalityRoute } from './background-modality-routing'
import { pluginGenerationOptions } from './plugin-generation-options'
import { decodePluginMedia, validateKnownMediaBytes } from './extension-plugin-service-bridge'
import { isExtensionRecord } from './extension-validation'

const ocr = new MediaToolingService()
export async function inspectOcr(types: string[] = []) {
  const engines = new Set(types.map(type => type === 'application/pdf'))
  if (!engines.size) engines.add(false)
  for (const pdf of engines) if (!await ocr.inspectOcrEngine(pdf)) return 'missing_ocr'
}

async function withScratch<T>(work: (dir: string) => Promise<T>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-task-input-'))
  try { return await work(dir) } finally { await fs.rm(dir, { recursive: true, force: true }) }
}

async function readOcr(input: CapabilityExecution, signal: AbortSignal) {
  if (!input.media?.length) throw new Error('unsupported_input')
  const output: string[] = []
  for (const item of input.media) {
    input.assertCurrent()
    signal.throwIfAborted()
    const pdf = item.mimeType === 'application/pdf'
    if (pdf && item.bytes.toString('ascii', 0, 5) !== '%PDF-') throw new Error('unsupported_input')
    const finish = beginUsageOperation({ ...input.usage, runId: randomUUID(), capability: input.capability })
    try {
      const text = await withScratch(async dir => {
        const file = path.join(dir, pdf ? 'source.pdf' : 'source' + path.extname(item.name))
        const result = path.join(dir, 'result.txt')
        await fs.writeFile(file, item.bytes, { flag: 'wx', mode: 0o600, signal })
        input.assertCurrent()
        const extracted = pdf ? await ocr.extractPdfOcrText(file, result, path.join(dir, 'result.pdf'), signal)
          : await ocr.extractImageOcrText(file, result, { profile: 'basic', signal })
        signal.throwIfAborted()
        if (!extracted.ok) throw new Error(extracted.toolAvailable ? 'ocr_failed' : 'missing_ocr')
        return await fs.readFile(result, { encoding: 'utf8', signal })
      })
      output.push(text)
      finish?.('completed', undefined, { characters: text.length, ...(!pdf && { pages: 1 }) })
    } catch (error) {
      finish?.(signal.aborted ? 'cancelled' : 'failed')
      throw error
    }
  }
  return output.join('\n')
}

/** Keep an accepted operation on its original channel. Count the submission, never a cache hit or poll. */
export async function executeModality(input: CapabilityExecution) {
  const config = loadConfig()
  const route = modalityRoute(config, input)
  const { provider, model, reason, localOnly } = route
  if (reason || !provider) throw new Error(reason ?? 'missing_channel')
  const stamp = routeStamp(config, provider)
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, input.signal])
  const current = () => {
    try {
      input.assertCurrent()
      const next = loadConfig()
      if (routeStamp(next, provider) !== stamp || JSON.stringify(modalityRoute(next, input)) !== JSON.stringify(route)) controller.abort()
    } catch { controller.abort() }
  }
  const assertCurrent = () => { current(); signal.throwIfAborted() }
  const unsubscribe = registerRuntimeConfigurationListener(current)
  const unobserve = observeAuxiliaryRun(current)
  const detach = registerProviderCredentialOwnerListener(name => { if (name === provider) controller.abort() })
  const { capability, usage, media = [] } = input
  let finish: ReturnType<typeof beginModalityUsage>
  let failure: unknown
  const submit = () => {
    assertCurrent()
    const retry = !!finish
    finish?.('failed')
    finish = undefined
    try { finish = beginModalityUsage(usage, { provider, model, capability, retry }) }
    catch (error) { failure = error; controller.abort(); throw error }
  }
  const transport = resolveProviderHostFetch()
  const workflow = model && config.providers[provider]?.localRuntime?.generationModels?.[model]?.media?.protocol === 'comfyui'
  const fetchImpl: typeof fetch = async (url, init) => {
    const address = url instanceof Request ? url.url : String(url)
    if (localOnly && !isLocalModalityEndpoint(address)) throw new Error('local_only')
    // ComfyUI file transfers and reads are not model submissions. Only the graph POST consumes a request.
    const upload = workflow && init?.body instanceof FormData
    const poll = (workflow || capability === 'video.generate' || capability === 'model3d.generate') && !!finish
    if (upload || poll) {
      assertCurrent()
      if (upload && usageBudgetBlocked(usage)) {
        failure = new Error('usage_budget')
        controller.abort()
        throw failure
      }
    } else submit()
    const done = (upload || poll) && beginUsageOperation({ ...usage, runId: randomUUID(), stepId: upload ? 'upload' : 'poll', capability })
    try {
      const result = await transport(url, { ...init, ...(localOnly && { redirect: 'error' }) })
      if (done) done(result.ok ? 'completed' : 'failed')
      return result
    } catch (error) { if (done) done(signal.aborted ? 'cancelled' : 'failed'); throw error }
  }
  const output: UsageOutput = {}
  const run = async () => {
    assertCurrent()
    if (model) input.select?.({ provider, modelId: model })
    if (capability === 'document.ocr') return readOcr(input, signal)
    const data = isExtensionRecord(input.data) ? input.data : {}
    const text = typeof input.data === 'string' ? input.data : typeof data.text === 'string' ? data.text
      : typeof data.prompt === 'string' ? data.prompt : input.instruction
    const configSnapshot = boundModalityConfig(config, capability, provider, model)
    if (capability === 'model3d.generate') {
      if (media.length > 1 || media.length && data.prompt !== undefined) throw new Error('unsupported_input')
      return withScratch(async dir => {
        const files: Record<string, string> = {}
        if (media[0]) {
          const file = path.join(dir, 'image' + path.extname(media[0].name))
          await fs.writeFile(file, media[0].bytes, { flag: 'wx', mode: 0o600, signal })
          files.sourceImage = file
        }
        const { mode, faceCount, pbr, textureResolution } = data
        return withGeneratedModel3d({ ...(files.sourceImage ? { sourceImage: 'sourceImage' } : { prompt: text }),
          mode, faceCount, pbr, textureResolution, channelId: provider, model }, files, signal, async file => {
          assertCurrent()
          output.items = 1
          return { files: [{ bytes: await fs.readFile(file.path, { signal }), mimeType: file.mimeType }] }
        }, configSnapshot, fetchImpl, submit)
      })
    }
    if (capability === 'video.generate') {
      return withScratch(async dir => {
        const files: Record<string, string> = {}
        for (const [index, source] of media.entries()) {
          const clip = source.mimeType.startsWith('video/')
          if (clip) validateKnownMediaBytes(source.bytes, source.mimeType)
          const file = path.join(dir, (clip ? 'clip' : 'image') + index + path.extname(source.name))
          await fs.writeFile(file, source.bytes, { flag: 'wx', mode: 0o600, signal })
          files[(clip ? 'referenceVideo' : 'reference') + index] = file
        }
        return withGeneratedVideo({ prompt: text, channelId: provider, model, ...pluginGenerationOptions('video', data) }, files, signal, async file => {
          const files = [{ bytes: await fs.readFile(file.path, { signal }), mimeType: file.mimeType }]
          if (file.poster) files.push({ bytes: await fs.readFile(file.poster.path, { signal }), mimeType: file.poster.mimeType })
          output.items = 1
          if (file.durationSec !== undefined) output.durationMs = Math.round(file.durationSec * 1000)
          return { files }
        }, configSnapshot, fetchImpl, submit)
      })
    }
    if (capability === 'image.generate' || capability === 'image.edit') {
      if (capability === 'image.edit' && !media.length) throw new Error('unsupported_input')
      const result = await runRuntimeImageGeneration({ sessionId: 'plugin-task:' + randomUUID(), signal, fetchImpl,
        configSnapshot,
        beforePluginSubmit: submit,
        args: { prompt: text, channelId: provider, ...(model && { model }), ...pluginGenerationOptions('image', data) },
        referenceMedia: media.map(item => ({ fileName: item.name, relativePath: item.name, bytes: item.bytes, mimeType: item.mimeType })) })
      if (result.status !== 'media') throw new Error(result.reasonCode)
      output.items = result.generated.imageUsage?.outputImageCount ?? 1
      return { files: [{ bytes: result.generated.bytes, mimeType: result.generated.mimeType }] }
    }
    const deps = { signal, configSnapshot, fetchImpl, beforePluginSubmit: submit }
    if (capability === 'speech.transcribe') {
      const audio = media[0]
      if (!audio) throw new Error('unsupported_input')
      const options = transcriptionOptions(data)
      const result = await transcribeSpeech({ audioBase64: audio.bytes.toString('base64'), mimeType: audio.mimeType,
        fileName: audio.name, model, channelId: provider, ...options }, deps)
      if (!result.ok) throw new Error(result.reasonCode)
      if (result.durationMs !== undefined) output.durationMs = result.durationMs
      return parseTranscription(result, options.timestamps)
    }
    if (capability !== 'speech.synthesize') throw new Error('unsupported_capability')
    const value = await synthesizeSpeech({ text, model, channelId: provider }, { ...deps,
      ttsCache: getDefaultTtsAudioCache(), connectWebSocket(url, headers, observer) {
        if (localOnly && !isLocalModalityEndpoint(url.replace(/^ws/u, 'http'))) throw new Error('local_only')
        submit()
        return connectElectronVoiceWebSocket(url, headers, observer)
      } })
    if (!value.ok || !value.mimeType || !value.audioBase64) throw new Error(value.reasonCode ?? 'invalid_output')
    if (value.cached) beginUsageOperation({ ...usage, runId: randomUUID(), stepId: 'cache', capability })?.('completed')
    const bytes = decodePluginMedia(value.audioBase64)
    const mimeType = value.mimeType.split(';')[0].trim()
    validateKnownMediaBytes(bytes, mimeType)
    output.items = 1
    output.characters = text.length
    return { files: [{ bytes, mimeType }] }
  }
  try {
    const result = await run()
    assertCurrent()
    finish?.('completed', output)
    return result
  } catch (error) {
    finish?.(signal.aborted ? 'cancelled' : 'failed')
    throw failure ?? error
  } finally { unsubscribe(); unobserve(); detach() }
}
