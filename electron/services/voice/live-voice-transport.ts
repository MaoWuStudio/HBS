// SPDX-License-Identifier: MPL-2.0
import { LIVE_RTC_SAMPLE_MS, type LiveVoiceProviderId } from '@shared/contracts/voiceRouting'
import { LiveFrameScheduler } from '@shared/live/liveFrameScheduler'
import type { LiveVideoProfile } from '@shared/providers/capabilities/liveVideo'
import type { ConnectVoiceWebSocket, VoiceWebSocketHandle, VoiceWebSocketObserver } from './runtime-voice-service'
import { isValidSdpAnswer, isValidSdpOffer } from './live-wire-utils'
import type { LiveVideoDiagnostics, WrittenVideoFrame } from './live-video-diagnostics'

export const LIVE_SETUP_TIMEOUT_MS = 15_000

interface PcmPayload { sampleRate: number; bytes: number; video?: WrittenVideoFrame }
interface LivePacket { data: string; video?: LiveVideoProfile; pcm?: PcmPayload | undefined }

/** The call owns the observers, turn buffers and recorder. Only the wire is replaced.
 * Queue new input during handshake; never replay packets sent on the previous wire. */
export class LiveVoiceTransport implements VoiceWebSocketHandle {
  private wire?: VoiceWebSocketHandle
  private generation = 0
  private wireSequence = 0
  private pending: LivePacket[] | undefined
  private readonly frames = new LiveFrameScheduler()
  private meter?: { at: number; bytes: number; rate: number }
  private timer?: ReturnType<typeof setTimeout>
  private disposed = false
  private observer?: VoiceWebSocketObserver

  constructor(private readonly options: {
    maxVideoFps?: number | undefined
    videoDiagnostics?: LiveVideoDiagnostics
    audioLog?: { callId: string; channel: LiveVoiceProviderId | 'google-vertex' } | undefined
    connect: ConnectVoiceWebSocket
    url: string
    headers: Readonly<Record<string, string>>
    refreshHeaders?: () => Promise<Readonly<Record<string, string>>>
    setupTimeout: number
  }) {}

  get connectionSequence() { return this.wireSequence }

  open(observer: VoiceWebSocketObserver) {
    this.observer = observer
    this.attach(this.options.headers)
  }

  /** Only an unopened initial wire can be retried. A session.update must never be replayed. */
  openRealtime(observer: VoiceWebSocketObserver, signal: AbortSignal) {
    let opened = false
    let retries = 0
    const finish = () => {
      clearTimeout(this.timer)
      signal.removeEventListener('abort', cancel)
    }
    const cancel = () => {
      finish()
      observer.error(new Error('call_cancelled'))
    }
    const failed = (error: Error) => {
      if (opened) return observer.error(error)
      const message = error.message
      const transient = /timed? ?out|ECONN|EAI_AGAIN|ENET|EHOST|ENOTFOUND|EPIPE|socket|network|TLS handshake|connection|closed during setup|\b(?:408|50[0234])\b/iu.test(message)
      if (!signal.aborted && !retries && transient && !/\b4(?!08)\d\d\b|quota|model|auth|forbidden|api.key|certificate|policy|permission|billing/iu.test(message)) {
        retries++
        this.suspend()
        queueMicrotask(() => { if (!signal.aborted && !this.disposed) dial() })
        return
      }
      finish()
      observer.error(error)
    }
    const dial = () => {
      this.timer = setTimeout(() => failed(new Error('Realtime WebSocket handshake timed out.')), this.options.setupTimeout)
      try {
        this.open({
          opened: () => {
            if (!opened) { opened = true; finish() }
            observer.opened()
          },
          message: observer.message,
          error: failed,
          closed: (code, reason) => {
            if (opened || ![1001, 1005, 1006, 1011, 1012, 1013].includes(code)) {
              if (!opened) finish()
              observer.closed(code, reason)
            } else failed(new Error('WebSocket closed during setup ' + code + ' ' + reason))
          },
        })
      } catch (error) {
        failed(error instanceof Error ? error : new Error(String(error)))
      }
    }
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    dial()
  }

  private attach(headers: Readonly<Record<string, string>>) {
    const observer = this.observer!
    const generation = this.generation
    ++this.wireSequence
    this.meter = undefined
    const current = () => !this.disposed && generation === this.generation
    this.wire = this.options.connect(this.options.url, headers, {
      opened: () => { if (current()) observer.opened() },
      message: data => { if (current()) observer.message(data) },
      closed: (code, reason) => {
        if (!current()) return
        if (this.pending) this.fail(reason || '续接握手期间连接关闭。')
        else observer.closed(code, reason)
      },
      error: error => {
        if (!current()) return
        if (this.pending) this.fail(error.message)
        else observer.error(error)
      },
    })
  }

  /** Setup is the only packet allowed before the replacement is ready. */
  sendSetup(data: string) { this.wire!.send(data) }

  suspend() {
    ++this.generation
    clearTimeout(this.timer)
    this.pending = undefined
    this.wire?.close(1000, 'video_handoff')
    this.wire = undefined
  }

  resume(replaceModel = false) {
    if (this.disposed || (this.pending && !replaceModel)) return
    clearTimeout(this.timer)
    this.clearPendingFrame()
    this.pending ??= []
    const generation = ++this.generation
    this.wire?.close(1000, 'session_continuation')
    this.timer = setTimeout(() => this.fail('续接握手超时。'), this.options.setupTimeout)
    void (async () => {
      const headers = await this.options.refreshHeaders?.() ?? this.options.headers
      if (!this.disposed && generation === this.generation) this.attach(headers)
    })().catch((error: unknown) => {
      if (generation === this.generation) this.fail(error instanceof Error ? error.message : String(error))
    })
  }

  get resuming() { return this.pending !== undefined }

  ready(seed?: string) {
    if (!this.pending || this.disposed) return
    clearTimeout(this.timer)
    try {
      if (seed) this.wire!.send(seed)
      for (const packet of this.pending) {
        this.write(packet.data, packet.pcm, packet.video)
        if (packet.video) this.frames.sent(packet.video)
      }
      this.pending = undefined
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error))
    }
  }

  fail(reason: string) {
    if (this.disposed) return
    this.close(1000, 'continuation_failed')
    this.observer?.closed(1011, reason)
  }

  clearPendingFrame() {
    if (this.pending) this.pending = this.pending.filter(packet => !packet.video)
  }

  /** Pace at the socket, not just at capture. No video writes during a handshake:
   * at most one eligible frame can be flushed, timed from its actual write. */
  sendFrame(data: string, profile: LiveVideoProfile): { frameRetryMs?: number } {
    if (this.disposed || (!this.pending && !this.wire)) return {}
    const wait = this.frames.waitMs()
    if (wait) return { frameRetryMs: wait }
    // IPC arrival jitter may bunch frames that were correctly spaced at the
    // renderer. Enforce the same lower ceiling at the actual socket write.
    const maxFps = this.options.maxVideoFps
    const effective = maxFps && maxFps < profile.maxFps ? { ...profile, maxFps } : profile
    if (this.pending) {
      this.clearPendingFrame()
      this.pending.push({ data, video: effective })
    } else {
      this.write(data, undefined, effective)
      this.frames.sent(effective)
    }
    return {}
  }

  send(data: string, pcm?: PcmPayload) {
    if (this.disposed || (!this.pending && !this.wire)) return
    if (this.pending) this.pending.push({ data, pcm })
    else this.write(data, pcm)
  }

  private write(data: string, pcm?: PcmPayload, video?: LiveVideoProfile) {
    this.wire!.send(data)
    if (video) this.options.videoDiagnostics?.written({ wire: 'jpeg', maxFps: video.maxFps })
    else if (pcm?.video) this.options.videoDiagnostics?.written(pcm.video)
    const log = this.options.audioLog
    if (!log || !pcm || !Number.isSafeInteger(pcm.sampleRate) || pcm.sampleRate <= 0) return
    // Count PCM payload submitted to this wire, excluding base64/JSON and
    // transport overhead. Establish a new baseline on each connection.
    const now = performance.now()
    const meter = this.meter
    const initial = !meter || meter.rate !== pcm.sampleRate
    if (!initial) {
      meter.bytes += pcm.bytes
      if (now - meter.at < LIVE_RTC_SAMPLE_MS) return
    }
    const format = { call: liveCallLogRef(log.callId), channel: log.channel, codec: 'pcm16le',
      sampleRate: pcm.sampleRate, channels: 1, nominalKbps: pcm.sampleRate * 16 / 1000 }
    if (initial) {
      this.meter = { at: now, bytes: 0, rate: pcm.sampleRate }
      console.info('[LiveVoice] PCM audio', format)
      return
    }
    const elapsed = now - meter.at
    console.info('[LiveVoice] PCM audio', { ...format, payloadKbps: Math.round(80 * meter.bytes / elapsed) / 10 })
    meter.at = now
    meter.bytes = 0
  }

  close(code?: number, reason?: string) {
    this.disposed = true
    this.pending = undefined
    clearTimeout(this.timer)
    this.wire?.close(code, reason)
  }
}

export function liveCallLogRef(callId: string) {
  return /^live-[a-f0-9]{8}-/u.exec(callId)?.[0].slice(5, 13)
}

// Never log a provider's free-form message, request body, SDP, or identifiers
// supplied by the renderer. Keep only protocol classifications useful for triage.
export function logLiveProviderError(
  callId: string, stage: 'offer' | 'realtime', error: unknown,
  details: { status?: number; emptyCommit?: boolean },
) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null
  const param = error && typeof error === 'object' && 'param' in error ? error.param : null
  const known = [
    'input_audio_buffer_commit_empty', 'input_audio_buffer_too_small', 'invalid_request_error',
    'invalid_value', 'unsupported_value', 'missing_required_parameter', 'unknown_parameter',
    'invalid_type', 'invalid_sdp', 'invalid_model', 'model_not_found', 'context_length_exceeded',
    'session_expired', 'rate_limit_exceeded', 'insufficient_quota', 'server_error',
    'conversation_already_has_active_response', 'response_cancel_not_active',
  ]
  console.warn('[LiveVoice] Provider error', {
    call: liveCallLogRef(callId), stage, ...details,
    code: known.find(value => value === code) ?? 'unknown',
    field: typeof param === 'string'
      ? /^(?:session\.)?(input|model|audio|instructions|speech_eagerness|delegation|store|transport|sdp)(?:\.|\[|$)/u.exec(param)?.[1]
      : undefined,
  })
}

export async function exchangeLiveOffer(input: {
  callId: string
  fetch: typeof fetch
  apiKey: string
  sdp: string
  signal: AbortSignal
  model: string
  voice: string
  instructions: string
  history: readonly { role: string; text: string }[]
  eagerness: 'low' | 'medium' | 'high'
}) {
  if (!isValidSdpOffer(input.sdp)) throw new Error('live_offer_invalid')
  const session = {
    model: input.model, instructions: input.instructions, speech_eagerness: input.eagerness,
    audio: { output: { voice: input.voice } }, delegation: { type: 'client' }, store: false,
    input: input.history.filter(m => m.text).map(m => ({
      type: 'message', role: m.role === 'assistant' ? 'assistant' : 'user',
      content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.text }],
    })),
  }
  const result = await input.fetch('https://api.openai.com/v1/live/sessions', {
    method: 'POST', redirect: 'error', signal: input.signal,
    headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, transport: { type: 'webrtc', sdp: input.sdp } }),
  }).catch(() => { throw new Error('live_offer_transport_failed') })
  if (!result.ok) {
    const body: unknown = await result.json().catch(() => null)
    const error = body && typeof body === 'object' && 'error' in body ? body.error : null
    logLiveProviderError(input.callId, 'offer', error, { status: result.status })
    throw new Error('live_offer_rejected_' + result.status)
  }
  const data: unknown = await result.json().catch(() => null)
  const transport = data && typeof data === 'object' && 'transport' in data ? data.transport : null
  const sdp = transport && typeof transport === 'object' && 'sdp' in transport ? transport.sdp : undefined
  if (!isValidSdpAnswer(sdp, input.apiKey)) throw new Error('live_answer_invalid')
  return sdp
}

export function isRealtimeDurationLimit(reason: string) {
  const text = reason.replaceAll('_', ' ')
  return /\bsession (?:has )?expired\b|\b(?:session|connection) (?:duration|time) limit\b|\b(?:maximum|max) (?:session|connection) duration\b|\b(?:session|connection)\b.{0,48}\b(?:max(?:imum)? duration|time limit)\b/iu.test(text)
}
