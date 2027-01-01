// SPDX-License-Identifier: MPL-2.0
import { isRealtimeChannel } from '@shared/providers/capabilities/realtimeVoice'
import { withGeneratedModel3d } from '../tools/model3d-generation/runtime-model3d-generation-service'
import { withGeneratedVideo } from '../tools/video-generation/runtime-video-generation-service'
import { videoInputKind } from '../tools/video-generation/video-inputs'
import { routeStamp } from '../providers/auxiliary-models'
import { registerProviderCredentialOwnerListener } from '../providers/auth/provider-auth-store'
import { boundModalityConfig, isLocalModalityRoute, modalityRoute } from './background-modality-routing'
import { pluginGenerationOptions } from './plugin-generation-options'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { HbsModalityLiveEvent, HbsPluginModalityKind } from '@hongbaoshu/frontend-api/plugin'
import { isLocalLiveChannelId, resolveLiveVoiceExecutionPreference, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { loadConfig, registerRuntimeConfigurationListener } from '../config/config-store'
import { localLiveTarget } from '../config/local-live-channel'
import { observeAuxiliaryRun } from '../config/auxiliary-routing-settings'
import { isLocalModalityEndpoint } from '../tools/modality-provider-credentials'
import { getDefaultTtsAudioCache } from '../voice/tts-audio-cache'
import { parseTranscription, transcriptionOptions } from '../voice/transcription-contract'
import { resolveProviderHostFetch } from '../providers/protocol/host-fetch'
import { runRuntimeImageGeneration } from '../tools/image-generation/runtime-image-generation-service'
import { buildOrderedVoiceChannelCandidates, connectElectronVoiceWebSocket, inspectConfiguredVoiceChannel, synthesizeSpeech, transcribeSpeech } from '../voice/runtime-voice-service'
import { ensureExtensionDirectory, openExtensionFile, requireExtensionDirectory } from './extension-files'
import { ExtensionOperationError, isExtensionRecord } from './extension-manifest'
import { decodePluginMedia, mediaMime, openPluginMedia, safeMediaName, validateKnownMediaBytes } from './extension-plugin-service-bridge'
import { LiveVoiceSessionManager } from '../voice/live-voice-session-service'

function unavailable(code?: string): never {
  if (code?.includes('no_channel') || code?.includes('unconfigured') || code?.includes('disabled')) throw new ExtensionOperationError('not_configured', 'The requested modality is not configured.')
  throw new ExtensionOperationError('unavailable', 'The modality operation failed.')
}

function optionalText(value: unknown) {
  if (value === undefined || typeof value === 'string') return value
  throw new Error('Expected text.')
}

function operationId(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid operationId.')
  return value
}

type PickedModel = (operation: string) => ReturnType<import('./extension-model-picker').ExtensionModelPicker['resolve']>
import { livePerception } from '../voice/live-perception-coordinator'

interface Operation { controller: AbortController; voice: boolean; live?: LiveVoiceSessionManager; callId?: string; closing?: Promise<void> }

/** One instance per document generation. Its token never identifies another frame or its leases. */
export class ExtensionModalityBridge {
  private readonly media = new Map<string, string>()
  private readonly operations = new Map<string, Operation>()

  constructor(private readonly root: string, private readonly installationId: string, private readonly token: string,
    private readonly grants: readonly HbsPluginModalityKind[], private readonly lifetime: AbortSignal,
    private readonly publish: (event: HbsModalityLiveEvent) => void,
    private readonly trackVoiceClose?: (closing: Promise<void>) => void) {
    lifetime.addEventListener('abort', () => {
      for (const operation of this.operations.values()) operation.controller.abort()
      for (const id of this.media.keys()) void this.removeMedia(id)
      this.media.clear()
    }, { once: true })
  }

  abortLiveCalls(): void {
    for (const operation of this.operations.values()) if (operation.voice) operation.controller.abort()
  }

  private async removeMedia(id: string) {
    await fs.unlink(path.join(this.root, 'host-media', id)).catch(error => {
      if (error.code !== 'ENOENT') console.error('[Extensions] Media cleanup failed:', error.code)
    })
  }

  private async lease(bytes: Buffer, mimeType: string, signal: AbortSignal) {
    const id = randomUUID(), directory = path.join(this.root, 'host-media')
    const root = await requireExtensionDirectory(this.root)
    await ensureExtensionDirectory(directory, root)
    signal.throwIfAborted()
    const handle = await fs.open(path.join(directory, id), 'wx', 0o600)
    try {
      try { await handle.writeFile(bytes) } finally { await handle.close() }
      signal.throwIfAborted()
      this.media.set(id, mimeType)
      return { mediaUrl: `hbs-extension://${this.token}/__host-media/${id}`, mimeType, byteLength: bytes.byteLength }
    } catch (error) { await this.removeMedia(id); throw error }
  }

  private async leaseFile(file: { path: string; byteLength: number; mimeType: string }, signal: AbortSignal) {
    const id = randomUUID(), root = await requireExtensionDirectory(this.root)
    const dir = path.join(root, 'host-media')
    await ensureExtensionDirectory(dir, root)
    try {
      await fs.copyFile(file.path, path.join(dir,id), fs.constants.COPYFILE_EXCL)
      signal.throwIfAborted()
      this.media.set(id,file.mimeType)
      return { mediaUrl: 'hbs-extension://' + this.token + '/__host-media/' + id, mimeType: file.mimeType, byteLength: file.byteLength }
    } catch (error) { await this.removeMedia(id); throw error }
  }

  async openMedia(id: string) {
    const mime = this.media.get(id)
    if (!mime || this.lifetime.aborted) throw new Error('Media lease expired.')
    return { ...await openExtensionFile(this.root, 'host-media/' + id), mime, signal: this.lifetime }
  }

  private async readMedia(value: unknown, kind: 'audio' | 'image') {
    const fileName = safeMediaName(value), mimeType = mediaMime(fileName)
    if (!mimeType?.startsWith(kind + '/')) throw new Error('Unexpected plugin media type.')
    const { handle } = await openPluginMedia(this.root, this.installationId, fileName)
    try {
      const bytes = await handle.readFile()
      validateKnownMediaBytes(bytes, mimeType)
      return { fileName, relativePath: fileName, bytes, mimeType }
    } finally { await handle.close() }
  }

  private async withInputFiles<T>(values: Record<string,unknown>, family: 'audio' | 'image' | 'video', signal: AbortSignal,
    use: (files: Record<string,string>) => Promise<T>) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-plugin-media-'))
    try {
      const files: Record<string,string> = {}
      for (const [key,value] of Object.entries(values)) {
        if (value === undefined) continue
        const name = safeMediaName(value), mime = mediaMime(name)
        const expected = family === 'video' ? videoInputKind(key) : family
        if (!mime?.startsWith(expected + '/')) throw new Error('Unexpected plugin media type.')
        const file = await openPluginMedia(this.root, this.installationId, name)
        try {
          const before = await file.handle.stat({ bigint: true })
          const head = Buffer.alloc(64)
          const { bytesRead } = await file.handle.read(head, 0, head.length, 0)
          validateKnownMediaBytes(head.subarray(0, bytesRead), mime)
          const target = path.join(directory, key + path.extname(name))
          await fs.writeFile(target, file.handle.createReadStream({ start: 0, autoClose: false }), { flag: 'wx', mode: 0o600, signal })
          const after = await file.handle.stat({ bigint: true })
          if (after.size !== before.size || after.ctimeNs !== before.ctimeNs) throw new Error('Plugin input changed.')
          files[key] = target
        } finally { await file.handle.close() }
      }
      signal.throwIfAborted()
      return await use(files)
    } finally { await fs.rm(directory, { recursive: true, force: true }) }
  }

  private capabilities() {
    const config = loadConfig()
    const available = (capability: string) => !modalityRoute(config, { installationId: this.installationId, capability }).reason
    const live = config.voiceSettings?.live
    const execution = resolveLiveVoiceExecutionPreference(live?.execution, 'auto')
    return {
      ...(this.grants.includes('model3d') && { model3d: available('model3d.generate') }),
      video: this.grants.includes('video') && available('video.generate'),
      tts: this.grants.includes('tts') && available('speech.synthesize'),
      stt: this.grants.includes('stt') && available('speech.transcribe'),
      liveVoice: this.grants.includes('live-voice') && execution !== 'off' &&
        (execution === 'meta_muse' || isRealtimeChannel(execution) || isLocalLiveChannelId(execution) ? [execution] : [
          ...buildOrderedVoiceChannelCandidates({ execution, preferredChannelId: live?.channelId }),
          ...(execution === 'auto' ? ['meta_muse', 'qwen', 'xai', 'doubao_voice'] : []),
        ])
          .some(id => {
            const channel = inspectConfiguredVoiceChannel(id, config)
            return channel?.endpoint.supportsLiveVoice && (!isLocalLiveChannelId(id)
              || !!localLiveTarget(id, channel.providerConfig, live?.localRoutes?.[id]))
          }),
      image: this.grants.includes('image') && available('image.generate'),
    }
  }

  async request(raw: unknown, bound?: PickedModel) {
    this.lifetime.throwIfAborted()
    if (!isExtensionRecord(raw) || typeof raw.type !== 'string') throw new Error('Invalid modality request.')
    if (raw.type === 'modality:get-capabilities') return this.capabilities()
    if (raw.type === 'modality:cancel') {
      const op = this.operations.get(operationId(raw.operationId))
      op?.controller.abort()
      await op?.closing
      return null
    }
    const kind = raw.type === 'modality:tts-synthesize' ? 'tts' : raw.type === 'modality:stt-transcribe' ? 'stt'
      : raw.type === 'modality:model3d-generate' ? 'model3d'
      : raw.type === 'modality:video-generate' ? 'video' : raw.type === 'modality:image-generate' ? 'image'
        : raw.type === 'modality:live-voice-open' || raw.type === 'modality:live-voice-audio' || raw.type === 'modality:live-voice-end-input' ? 'live-voice' : undefined
    if (!kind || !this.grants.includes(kind)) throw new Error('Modality is not granted.')
    const input = kind === 'live-voice' ? raw : raw.request
    if (!isExtensionRecord(input)) throw new Error('Invalid modality request.')
    if (raw.type === 'modality:live-voice-audio' || raw.type === 'modality:live-voice-end-input') {
      const op = this.operations.get(operationId(input.operationId))
      if (!op?.live || !op.callId || op.controller.signal.aborted) throw new Error('No active voice session.')
      if (raw.type === 'modality:live-voice-end-input') return op.live.sendAudioStreamEnd(op.callId)
      if (typeof input.sampleRate !== 'number' || !Number.isSafeInteger(input.sampleRate) || input.sampleRate <= 0) throw new Error('Invalid sample rate.')
      const pcm = decodePluginMedia(input.base64Audio)
      if (pcm.length % 2) throw new Error('Expected PCM16 audio.')
      return op.live.sendAudioChunk({ callId: op.callId, pcmBase64: input.base64Audio, sampleRate: input.sampleRate })
    }
    const id = input.operationId === undefined ? randomUUID() : operationId(input.operationId)
    if (this.operations.has(id)) throw new Error('Operation already active.')
    const op: Operation = { controller: new AbortController(), voice: kind === 'live-voice' }
    this.operations.set(id, op)
    const signal = AbortSignal.any([op.controller.signal, this.lifetime])
    const cleanup: (() => void)[] = []
    try {
      if (kind === 'live-voice') return await this.openVoice(id, op, signal, bound)
      const capability = kind === 'tts' ? 'speech.synthesize' : kind === 'stt' ? 'speech.transcribe'
        : kind === 'model3d' ? 'model3d.generate'
        : kind === 'video' ? 'video.generate' : Array.isArray(input.referenceMediaFiles) && input.referenceMediaFiles.length ? 'image.edit' : 'image.generate'
      if (bound) {
        const selection = bound(capability)
        const stop = () => op.controller.abort()
        selection.signal.addEventListener('abort', stop, { once: true })
        cleanup.push(() => selection.signal.removeEventListener('abort', stop))
      }
      const scope = { capability, installationId: this.installationId }
      const config = loadConfig()
      const generation = kind === 'image' || kind === 'video' || kind === 'model3d'
      const resolveRoute = (current: typeof config) => {
        const route = modalityRoute(current, scope)
        if (!bound) return route
        const { item, localOnly } = bound(capability)
        if (route.reason === 'disabled' || input.model !== undefined || ((route.localOnly || localOnly) &&
          (item.source !== 'local' || generation && !isLocalModalityRoute(current, item.provider)))) {
          throw new ExtensionOperationError('not_configured', 'The model binding cannot override this route.')
        }
        return { ...route, provider: item.provider, model: item.model, localOnly: route.localOnly || localOnly, reason: undefined }
      }
      const route = resolveRoute(config)
      const selected = !!bound || route.source !== 'original' || route.localOnly
      if (route.reason === 'disabled' || selected && route.reason) {
        throw new ExtensionOperationError('not_configured', 'The selected modality route is unavailable.')
      }
      const provider = generation && route.provider
      const stamp = provider && routeStamp(config, provider, route.model)
      if (provider) cleanup.push(registerProviderCredentialOwnerListener(name => { if (name === provider) op.controller.abort() }))
      const check = () => {
        try {
          const current = loadConfig()
          if (JSON.stringify(resolveRoute(current)) !== JSON.stringify(route)
            || provider && routeStamp(current, provider, route.model) !== stamp) op.controller.abort()
        } catch { op.controller.abort() }
      }
      cleanup.push(observeAuxiliaryRun(check), registerRuntimeConfigurationListener(check))
      const configSnapshot = selected && route.provider ? boundModalityConfig(config, capability, route.provider, route.model) : undefined
      const assertCurrent = () => { check(); signal.throwIfAborted() }
      const fetchImpl: typeof fetch = (url, init) => {
        assertCurrent()
        if (route.localOnly && !isLocalModalityEndpoint(url instanceof Request ? url.url : String(url))) throw new Error('local_only')
        return resolveProviderHostFetch()(url, { ...init, ...(route.localOnly && { redirect: 'error' }) })
      }
      const options = { signal, configSnapshot, fetchImpl }
      if (kind === 'tts') {
        if (typeof input.text !== 'string' || !input.text.trim() || input.speed !== undefined && (typeof input.speed !== 'number' || !Number.isFinite(input.speed) || input.speed <= 0)) throw new Error('Invalid speech synthesis request.')
        let leased: Awaited<ReturnType<typeof this.leaseFile>> | undefined
        const speed = input.speed
        const result = await this.withInputFiles({ referenceAudio: input.referenceMediaFile }, 'audio', signal, files =>
          synthesizeSpeech({ text: input.text, voice: optionalText(input.voice), speed: input.speed, voiceProfileId: optionalText(input.voiceProfileId),
            referenceText: optionalText(input.referenceText), referenceAudioPath: files.referenceAudio }, { ...options, referenceAudioFile: files.referenceAudio,
            ...(configSnapshot && { ttsCache: getDefaultTtsAudioCache() }),
            consumeAudioFile: async file => { leased = await this.leaseFile(file, signal) },
          speechHints: { language: optionalText(input.language), speed, styleHint: optionalText(input.styleHint) } }))
        if (result.ok && leased) return { ...leased, cached: result.cached === true, wordTimings: result.wordTimings }
        if (!result.ok || !result.audioBase64 || !result.mimeType) unavailable(result.reasonCode)
        return { ...await this.lease(decodePluginMedia(result.audioBase64), result.mimeType, signal), cached: result.cached === true, ...(result.wordTimings && { wordTimings: result.wordTimings }) }
      }
      if (kind === 'stt') {
        if ((input.mediaFile === undefined) === (input.base64Audio === undefined)) throw new Error('Invalid transcription request.')
        const hints = transcriptionOptions(input)
        return await this.withInputFiles({ media: input.mediaFile }, 'audio', signal, async files => {
          const mimeType = files.media ? mediaMime(files.media)! : optionalText(input.mimeType) ?? 'audio/wav'
          if (!/^audio\/[\w.+-]+(?:;[^\r\n]*)?$/iu.test(mimeType)) throw new Error('Expected audio MIME type.')
          const bytes = files.media ? undefined : decodePluginMedia(input.base64Audio)
          if (bytes) validateKnownMediaBytes(bytes, mimeType)
          const result = await transcribeSpeech({ audioBase64: bytes?.toString('base64'), mimeType, fileName: input.mediaFile,
            ...hints, privateInput: true }, { ...options, dictationPurpose: 'batch', dictationInstallationId: this.installationId,
              ...(files.media && { mediaFile: { absolutePath: files.media, byteLength: (await fs.stat(files.media)).size } }) })
          signal.throwIfAborted()
          if (!result.ok) unavailable(result.reasonCode)
          return parseTranscription(result, hints.timestamps)
        })
      }
      if (kind === 'model3d') {
        if (input.channelId !== undefined || input.outputPath !== undefined || input.sourceImage !== undefined
          || selected && input.model !== undefined && route.model !== input.model) throw new Error('Invalid model binding.')
        return await this.withInputFiles({ sourceImage: input.sourceImageMediaFile }, 'image', signal, async files => {
          const { prompt, mode, faceCount, pbr, textureResolution } = input
          const args = { prompt, mode, faceCount, pbr, textureResolution, model: selected ? route.model : input.model,
            ...(files.sourceImage && { sourceImage: 'sourceImage' }) }
          return withGeneratedModel3d(args, files, signal, async file => {
            check()
            signal.throwIfAborted()
            return this.leaseFile(file, signal)
          }, configSnapshot, fetchImpl, assertCurrent)
        })
      }
      if (kind === 'video') {
        if (selected && input.model !== undefined && input.model !== route.model) throw new Error('Invalid model binding.')
        const refs = input.referenceMediaFiles ?? []
        if (!Array.isArray(refs)) throw new Error('无效的参考图。')
        const clips = input.referenceVideoMediaFiles ?? []
        if (!Array.isArray(clips) || clips.some(clip => typeof clip !== 'string')) throw new Error('无效的参考视频。')
        const channelId = clips.length ? route.provider : undefined
        if (clips.length && (!channelId || !isLocalModalityRoute(config, channelId))) throw new Error('unsupported_input')
        const inputs = { firstFrame: input.firstFrameMediaFile, lastFrame: input.lastFrameMediaFile,
          ...Object.fromEntries(refs.map((v,i) => ['reference' + i,v])),
          ...Object.fromEntries(clips.map((v,i) => ['referenceVideo' + i,v])) }
        return await this.withInputFiles(inputs, 'video', signal, async files => {
          const model = selected ? route.model : input.model ?? (clips.length ? route.model : undefined)
          return await withGeneratedVideo({ prompt: input.prompt, model, channelId, ...pluginGenerationOptions('video', input) }, files, signal, async file => {
            const video = await this.leaseFile(file,signal)
            const poster = file.poster && await this.leaseFile(file.poster,signal)
            return { ...video, durationSec:file.durationSec, width:file.width, height:file.height, revisedPrompt:file.revisedPrompt,
              ...(poster && { posterMediaUrl:poster.mediaUrl }) }
          }, configSnapshot, fetchImpl, assertCurrent)
        })
      }
      if (kind === 'image') {
        if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.referenceMediaFiles !== undefined && !Array.isArray(input.referenceMediaFiles)) throw new Error('Invalid image request.')
        const referenceMedia = await Promise.all((input.referenceMediaFiles ?? []).map(file => this.readMedia(file, 'image')))
        assertCurrent()
        const result = await runRuntimeImageGeneration({ referenceMedia, sessionId: this.token, ...options, beforePluginSubmit: assertCurrent,
          args: { prompt: input.prompt, ...pluginGenerationOptions('image', input) } })
        assertCurrent()
        if (result.status !== 'media') unavailable(result.reasonCode)
        return { ...await this.lease(result.generated.bytes, result.generated.mimeType, signal), ...(result.generated.revisedPrompt && { revisedPrompt: result.generated.revisedPrompt }) }
      }
      throw new Error('Unknown modality request.')
    } catch (error) {
      if (error instanceof ExtensionOperationError) throw error
      throw new ExtensionOperationError('unavailable', signal.aborted ? 'Modality operation cancelled.' : 'Invalid or unavailable modality operation.')
    } finally {
      for (const stop of cleanup) stop()
      if (!op.callId && this.operations.get(id) === op) this.operations.delete(id)
    }
  }

  private async openVoice(id: string, op: Operation, signal: AbortSignal, bound?: PickedModel) {
    signal.throwIfAborted()
    const selection = bound?.('speech.live')
    const config = selection && loadConfig()
    const provider = selection?.item.provider
    const model = selection?.item.model
    const check = (url?: string) => {
      signal.throwIfAborted()
      if (!selection || !bound) return
      const current = bound('speech.live')
      if (current.item.identity !== selection.item.identity || current.localOnly !== selection.localOnly ||
          (url && current.localOnly && !isLocalModalityEndpoint(url.replace(/^ws/u, 'http')))) {
        throw new Error('The live selection is no longer available.')
      }
    }
    check()
    const live = op.live = new LiveVoiceSessionManager(livePerception)
    const stopSession = () => op.controller.abort()
    const validate = () => { try { check() } catch { stopSession() } }
    const unsubscribe = selection && registerRuntimeConfigurationListener(validate)
    selection?.signal.addEventListener('abort', stopSession, { once: true })
    const release = () => { unsubscribe?.(); selection?.signal.removeEventListener('abort', stopSession) }
    const close = () => {
      if (op.closing) return op.closing
      release()
      if (this.operations.get(id) === op) this.operations.delete(id)
      op.closing = Promise.resolve(live.shutdownAll())
      this.trackVoiceClose?.(op.closing)
      return op.closing
    }
    signal.addEventListener('abort', close, { once: true })
    const onEvent = (event: LiveVoiceEventDto) => {
      if (signal.aborted || this.operations.get(id) !== op) return
      if (event.type === 'audio_out') this.publish({ type: 'audio', operationId: id, base64Audio: event.pcmBase64, mimeType: 'audio/pcm;rate=' + event.sampleRate })
      if (event.type === 'transcript') this.publish({ type: 'transcript', operationId: id, text: event.text })
      if (event.type === 'status' && (event.status === 'error' || event.status === 'ended')) {
        this.publish({ type: event.status === 'error' ? 'error' : 'closed', operationId: id })
        if (op.callId) op.controller.abort()
      }
    }
    try {
      const start = provider ? { provider: provider === 'google-vertex' ? 'google' : provider, model } : {}
      const sessionId = 'plugin-live-' + crypto.randomUUID()
      const result = await live.startSession(start, {
        owner: { sessionId, rootSessionId: sessionId, actorKind: 'plugin', actorLabel: this.installationId, pluginId: this.installationId },
        ...(provider && config && { configSnapshot: { ...config, providers: { [provider]: config.providers[provider] } } }),
        signal, disableTools: true, executeTool: async () => ({ ok: false }), persistTurn: async () => false, onEvent,
        fetchImpl: (url, init) => {
          check(url instanceof Request ? url.url : String(url))
          return resolveProviderHostFetch()(url, { ...init, ...(selection?.localOnly && { redirect: 'error' }),
            signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })
        },
        connectWebSocket: (url, headers, observer, protocol) => {
          check(String(url))
          const socket = connectElectronVoiceWebSocket(url, headers, { ...observer, closed(code, reason) {
            signal.removeEventListener('abort', stop); observer.closed(code, reason)
          } }, protocol)
          const stop = () => socket.close()
          signal.addEventListener('abort', stop, { once: true })
          return socket
        } })
      if (!result.ok || !result.callId) unavailable(result.reasonCode)
      signal.throwIfAborted()
      op.callId = result.callId
      return { operationId: id, inputSampleRate: result.inputSampleRate, outputSampleRate: result.outputSampleRate }
    } catch (error) { signal.removeEventListener('abort', close); await close(); throw error }
  }
}
