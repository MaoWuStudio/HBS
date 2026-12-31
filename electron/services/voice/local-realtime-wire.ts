// SPDX-License-Identifier: MPL-2.0
import type { localLiveProfile } from '@shared/contracts/localLiveVoice'
import type { AppConfig } from '../config/config-store'
import { miniCpmRealtime } from '../providers/local/minicpm-realtime'
import { moshiEndpoint } from '../providers/local/moshi'
import { readLiveVoiceReference } from './voice-reference-audio'
import { mapRealtime } from './map-realtime'
import { moshiRealtime } from './moshi-realtime'
import { readLiveEvidence, type discoverLocalLive } from './local-live-discovery'
import { isLiveRecord, isValidJpegBase64, LIVE_SCREEN_REPLY_SILENCE_MS, LIVE_VOICE_REPLY_SILENCE_MS } from './live-wire-utils'
import type { LiveToolDeclaration } from './live-voice-session-service'
import type { LiveVideoDiagnostics } from './live-video-diagnostics'

type Target = ReturnType<typeof localLiveProfile> & { model: string }

function pcmRate(value: unknown, fallback: number) {
  const side = isLiveRecord(value) ? value : {}
  const format = isLiveRecord(side.format) ? side.format : {}
  const codec = typeof side.format === 'string' ? side.format : format.type
  const channels = format.channels ?? side.channels
  if (codec !== undefined && (typeof codec !== 'string' || !/^(?:pcm|pcm16|pcm_s16le|s16le|audio\/pcm)$/iu.test(codec))
    || channels !== undefined && channels !== 1) {
    throw new Error('live_audio_format_invalid')
  }
  const hz = format.rate ?? format.sample_rate ?? format.sample_rate_hz ?? side.rate ?? side.sample_rate ?? side.sample_rate_hz
  if (hz === undefined) return fallback
  // Web Audio's AudioBuffer range. Reject malformed negotiation before allocating resampling buffers.
  if (typeof hz !== 'number' || !Number.isSafeInteger(hz) || hz < 3000 || hz > 768000) throw new Error('live_sample_rate_invalid')
  return hz
}

export async function prepareLocalLiveProtocol(target: Target, input: {
  config: AppConfig; sessionId: string | undefined; metadata: Record<string, unknown> | null
  screenReplies: boolean; signal: AbortSignal
}) {
  if (target.format !== 'map') return
  if (!target.tools) throw new Error('MAP 全双工服务不提供用户转写分流，请在通话指令中选择原生工具。')
  const reference = await readLiveVoiceReference(target.mapReferenceWav, input.sessionId, input.config, input.metadata, input.signal)
  if (!reference && !input.screenReplies) throw new Error('MAP 语音输出需要参考音频。请在语音设置中填写 WAV 路径，或开启标注回复。')
  return { profile: miniCpmRealtime, reference }
}

const LOCAL_BARGE_IN_INT16_THRESHOLD = 400
const LOCAL_BARGE_IN_QUIET_SECONDS = 0.32

/** Keep service-specific wire details out of call authorization and history. */
export function localRealtimeWire(target: Target, instructions: string, tools: readonly LiveToolDeclaration[],
  prepared: Awaited<ReturnType<typeof prepareLocalLiveProtocol>>, decode: (data: unknown) => string,
  discovery?: Awaited<ReturnType<typeof discoverLocalLive>>, screenReplies = false, videoDiagnostics?: LiveVideoDiagnostics) {
  const adapter = target.format === 'moshi' ? moshiRealtime(moshiEndpoint(target)) : prepared && mapRealtime(prepared.profile, {
    model: target.model, video: target.video, reference: prepared.reference, instructions, tools, decode, videoDiagnostics,
  })
  const duplex = target.turn === 'continuous'
  let inputRate: number = target.inputRate
  let outputRate: number = target.outputRate
  let video = target.video
  let nativeTools = target.tools && !discovery?.awaitingToolSupport
  const offeringTools = target.tools && tools.length > 0
  let transcription = discovery?.transcription ?? (target.format !== 'moshi' && target.format !== 'map')
  let pendingImages: [string, string?] | undefined
  let sharedPrimary: string | undefined
  let videoChanges = false
  let audioClock = 0
  let unitMs = 1000
  let quiet = 0
  let lastMic: symbol | undefined
  let cut = false
  const format = (rate: number) => ({ format: { type: 'audio/pcm', rate } })
  return {
    adapter,
    url(base: string) {
      return adapter?.url(base) ?? base + (duplex ? '?duplex=1' : '?model=' + encodeURIComponent(target.model))
    },
    get userTranscription() { return transcription },
    continuous: duplex,
    truncatePlayback: target.truncatePlayback,
    get inputRate() { return inputRate },
    get outputRate() { return outputRate },
    playbackRate(event: Record<string, unknown>) {
      return pcmRate(event, outputRate)
    },
    get video() { return video },
    get videoChanges() { return videoChanges },
    get candidateFps() { return video && unitMs !== 1000 ? 1000 / unitMs : undefined },
    get nativeTools() { return nativeTools },
    // Acoustic onset only stops playback. It cannot authorize a tool or a change of task.
    microphone(audio: string, epoch: symbol | undefined) {
      const pcm = Buffer.from(audio, 'base64')
      let energy = 0
      for (let i = 0; i + 1 < pcm.length; i += 2) energy += pcm.readInt16LE(i) ** 2
      const n = Math.floor(pcm.length / 2)
      if (!epoch) lastMic = undefined
      if (n && energy) lastMic = epoch
      if (!n || energy < n * LOCAL_BARGE_IN_INT16_THRESHOLD ** 2) {
        quiet += n
        return false
      }
      const onset = !!epoch && duplex && quiet >= inputRate * LOCAL_BARGE_IN_QUIET_SECONDS
      quiet = 0
      return onset
    },
    bindMicrophone(epoch: symbol) {
      const match = lastMic === epoch
      lastMic = undefined
      return match
    },
    get cut() { return cut },
    interrupt() { cut = true },
    resume() { cut = false },
    setup: adapter?.setup ?? JSON.stringify({ type: 'session.update', session: {
      model: target.model, instructions,
      ...(target.format === 'nested' ? {
        type: 'realtime', output_modalities: screenReplies ? ['text'] : ['audio'],
        audio: {
          input: { ...format(inputRate), turn_detection: { type: 'server_vad', silence_duration_ms: screenReplies ? LIVE_SCREEN_REPLY_SILENCE_MS : LIVE_VOICE_REPLY_SILENCE_MS } },
          output: format(outputRate),
        },
      } : {
        modalities: screenReplies ? ['text'] : ['audio', 'text'], input_audio_format: 'pcm16', output_audio_format: 'pcm16',
        turn_detection: duplex ? null : { type: 'server_vad', silence_duration_ms: screenReplies ? LIVE_SCREEN_REPLY_SILENCE_MS : LIVE_VOICE_REPLY_SILENCE_MS },
      }),
      ...(offeringTools && { tools: tools.map(tool => ({ type: 'function', ...tool })) }),
    } }),
    updateReplyMode(enabled: boolean, nextInstructions: string) {
      if (adapter) return undefined
      return JSON.stringify({ type: 'session.update', session: {
        model: target.model,
        instructions: nextInstructions,
        ...(target.format === 'nested' ? {
          type: 'realtime',
          output_modalities: enabled ? ['text'] : ['audio'],
          audio: {
            input: { ...format(inputRate), turn_detection: { type: 'server_vad', silence_duration_ms: enabled ? LIVE_SCREEN_REPLY_SILENCE_MS : LIVE_VOICE_REPLY_SILENCE_MS } },
            output: format(outputRate),
          },
        } : {
          modalities: enabled ? ['text'] : ['audio', 'text'],
          ...(!duplex && { turn_detection: { type: 'server_vad', silence_duration_ms: enabled ? LIVE_SCREEN_REPLY_SILENCE_MS : LIVE_VOICE_REPLY_SILENCE_MS } }),
        }),
      } })
    },
    negotiate(value: unknown, setup = true) {
      const session = isLiveRecord(value) ? value : {}
      if (setup) {
        const audio = isLiveRecord(session.audio) ? session.audio : {}
        inputRate = pcmRate({ format: session.input_audio_format, rate: session.input_audio_sample_rate, ...(isLiveRecord(audio.input) ? audio.input : {}) }, inputRate)
        outputRate = pcmRate({ format: session.output_audio_format, rate: session.output_audio_sample_rate, ...(isLiveRecord(audio.output) ? audio.output : {}) }, outputRate)
      }
      const caps = readLiveEvidence(session, 'handshake')
      if (caps.video === false) {
        video = false
        pendingImages = undefined
        adapter?.frame(undefined)
      } else if (caps.video === true) {
        video = !target.videoDisabled
      }
      // This is a local wire extension. Neither a model name nor a cached
      // catalog entry establishes the layout of this connection's frame array.
      const features = isLiveRecord(session.capabilities) ? session.capabilities : {}
      // A duplex frame rides on a PCM unit. A declared period changes this
      // boundary only. It grants neither video access nor a second image.
      const hasPeriod = 'chunk_period_ms' in features || 'chunk_period_ms' in session
      if (!adapter && target.mode === 'duplex' && (setup || hasPeriod)) {
        const period = caps.chunkPeriodMs
        const next = period && Number.isSafeInteger(period * inputRate) ? period : 1000
        if (next !== unitMs) {
          unitMs = next
          audioClock = 0
          pendingImages = undefined
          sharedPrimary = undefined
        }
      }
      if (setup || !video || hasPeriod || 'video_frame_layout' in features || 'video_frame_layout' in session) {
        videoChanges = video && target.mode === 'duplex' && caps.video === true
          && caps.videoFrameLayout === 'latest_with_changes' && caps.chunkPeriodMs === 1000
        if (!videoChanges) {
          sharedPrimary = undefined
          if (pendingImages) pendingImages = [pendingImages[0]]
        }
      }
      if (caps.tools === false) nativeTools = false
      else if (setup && discovery?.awaitingToolSupport && offeringTools && caps.tools === true) nativeTools = true
      if (!adapter && caps.transcription !== undefined) transcription = caps.transcription
      discovery?.observe(session, offeringTools)
    },
    startupInSetup: duplex,
    context: (text: string) => JSON.stringify({ type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }),
    partial(event: Record<string, unknown>) {
      if (event.type === 'conversation.item.input_audio_transcription.updated' && typeof event.transcript === 'string') return event.transcript
    },
    frame(payload: Record<string, unknown>) {
      if (!video) throw new Error('live_video_model_unavailable')
      if (payload.type === 'audio-only') {
        sharedPrimary = undefined
        pendingImages = undefined
        adapter?.frame(undefined)
        return
      }
      if (payload.type !== 'frame' || !isValidJpegBase64(payload.data)) {
        throw new Error('live_frame_invalid')
      }
      if (!duplex) return JSON.stringify({ type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,' + payload.data }] } })
      if (adapter) adapter.frame(payload.data)
      else if (videoChanges && payload.changes !== undefined) {
        if (!isValidJpegBase64(payload.changes)) throw new Error('live_frame_invalid')
        pendingImages = [payload.data, payload.changes]
      } else pendingImages = [payload.data]
    },
    append(audio: string, bytes: number) {
      if (adapter) return adapter.append(Buffer.from(audio, 'base64'))
      if (!duplex) return JSON.stringify({ type: 'input_audio_buffer.append', audio })
      // Replace the pair atomically. Never combine an earlier crop with a newer primary.
      audioClock += bytes / 2 * 1000
      const boundary = audioClock >= inputRate * unitMs
      audioClock %= inputRate * unitMs
      // Opt-in services keep the current still on their visual clock. The
      // historical view is delivered only on the unit that consumed it.
      const frame = boundary && (pendingImages ?? (sharedPrimary && [sharedPrimary]))
      const reused = !pendingImages
      if (frame) {
        if (videoChanges) sharedPrimary = frame[0]
        pendingImages = undefined
      }
      const data = JSON.stringify({ type: 'input_audio_buffer.append', audio, input_audio_format: 'pcm16',
        sample_rate_hz: inputRate, ...(frame && { video_frames: frame }) })
      return frame ? { data, video: { wire: 'duplex' as const, maxFps: 1000 / unitMs, reused, changes: !!frame[1] } } : data
    },
    afterAudio() { return undefined },
  }
}
