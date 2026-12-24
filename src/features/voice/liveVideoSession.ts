// SPDX-License-Identifier: MPL-2.0
import { QWEN_IMAGE_BASE64_LIMIT } from '@shared/providers/capabilities/realtimeVoice'
import { supportsLiveVideoInput } from '@shared/contracts/modalityRouting'
import { LIVE_RTC_SAMPLE_MS, type LiveGuidePatch, type LiveMicrophoneNoiseReduction, type LiveVideoSource } from '@shared/contracts/voiceRouting'
import { LiveAudioUplink } from './liveAudioUplink'
import { LiveScreenSender, ScreenMotion, SCREEN_LONG_EDGE, MAX_SCREEN_FPS } from './liveScreenSender'
import { recordSharedVideo, type LocalVideoRecording } from './liveVideoRecording'
import { classifyLiveAudioCaptureProfile } from './audioDeviceProfile'

function encodeFrame(canvas: HTMLCanvasElement, provider: string) {
  if (provider === 'doubao_voice') {
    const frame = canvas.toDataURL('image/jpeg', 0.75).split(',')[1]!
    return frame.length <= 130 * 1024 ? frame : canvas.toDataURL('image/jpeg', 0.65).split(',')[1]!
  }
  let data = canvas.toDataURL('image/jpeg', 0.84).split(',')[1]!
  if (provider !== 'qwen' || data.length <= QWEN_IMAGE_BASE64_LIMIT) return data
  // Re-encode this frame, never queue it or change the local HD observation.
  for (const quality of [0.65, 0.45, 0.28]) {
    data = canvas.toDataURL('image/jpeg', quality).split(',')[1]!
    if (data.length <= QWEN_IMAGE_BASE64_LIMIT) return data
  }
  const small = document.createElement('canvas')
  const context = small.getContext('2d')
  if (!context) throw new Error('live_frame_invalid')
  let ratio = 1
  while (data.length > QWEN_IMAGE_BASE64_LIMIT) {
    ratio *= 0.75
    small.width = Math.max(1, Math.round(canvas.width * ratio))
    small.height = Math.max(1, Math.round(canvas.height * ratio))
    context.drawImage(canvas, 0, 0, small.width, small.height)
    data = small.toDataURL('image/jpeg', 0.65).split(',')[1]!
    if (small.width === 1 && small.height === 1) break
  }
  return data
}

// Gemini Live / Vertex Live 每秒最多上传一帧，切换共享源也沿用同一通话的时间戳。
// 百炼沿用相同节奏。WebRTC 的动态帧率与本地高清取帧不占用这里的发送时隙。
// https://ai.google.dev/gemini-api/docs/live-api/capabilities
const LIVE_JPEG_INTERVAL_MS = 1000
const DOUBAO_JPEG_INTERVAL_MS = 500

type SourceState = { shareAudioEnabled: boolean; videoSource: LiveVideoSource | null; videoStream: MediaStream | null }
function release(stream?: MediaStream) {
  stream?.getTracks().forEach(track => track.stop())
}

async function prioritizeSpeech(sender: RTCRtpSender) {
  if (!sender.getParameters || !sender.setParameters) return
  try {
    const parameters = sender.getParameters()
    const encoding = parameters.encodings[0]
    if (!encoding) return
    encoding.priority = 'high'
    if ('networkPriority' in encoding) encoding.networkPriority = encoding.priority
    await sender.setParameters(parameters)
  } catch {
    // Some engines expose read-only encoding priorities.
  }
}

// Keep NetEq in control. Only hint at additional headroom when delayed samples
// actually needed concealment, and return to the browser default after recovery.
function watchAudioReceiver(receiver: RTCRtpReceiver): (() => void) | undefined {
  if (!receiver?.getStats || !('jitterBufferTarget' in receiver)) return
  let last: RTCInboundRtpStreamStats | undefined
  let stopped = false
  let reading = false
  let hint = 0
  const sample = async () => {
    if (reading || stopped) return
    reading = true
    try {
      const report = await receiver.getStats()
      if (stopped) return
      report.forEach((stat: RTCInboundRtpStreamStats) => {
        if (stat.type !== 'inbound-rtp' || stat.kind !== 'audio') return
        const prev = last
        last = stat
        if (!prev || prev.ssrc !== stat.ssrc) return
        const emitted = (stat.jitterBufferEmittedCount ?? 0) - (prev.jitterBufferEmittedCount ?? 0)
        if (emitted <= 0) return
        const delayMs = 1000 * ((stat.jitterBufferDelay ?? 0) - (prev.jitterBufferDelay ?? 0)) / emitted
        const concealed = (stat.concealedSamples ?? 0) - (prev.concealedSamples ?? 0)
        const lost = (stat.packetsLost ?? 0) - (prev.packetsLost ?? 0)
        const jitterMs = 1000 * (stat.jitter ?? 0)
        // More buffering cannot repair packets that were simply lost.
        if (concealed > 0 && jitterMs > 0 && (lost <= 0 || jitterMs > delayMs)) {
          const target = Math.min(200, Math.ceil(delayMs + jitterMs))
          if (target > delayMs && target > hint) receiver.jitterBufferTarget = hint = target
        } else if (hint && concealed === 0) {
          hint = Math.max(0, hint - 10)
          receiver.jitterBufferTarget = hint || null
        }
      })
    } catch {
      // Stats and target hints are optional on older engines.
    } finally { reading = false }
  }
  void sample()
  const timer = setInterval(() => void sample(), 1000)
  return () => { stopped = true; clearInterval(timer) }
}

/** One call owns all senders. The microphone is borrowed from the existing audio bridge. */
export class LiveVideoSession {
  private peer?: RTCPeerConnection
  private events?: RTCDataChannel
  private video?: RTCRtpSender
  private screenSender?: LiveScreenSender
  private sharedTrack?: MediaStreamTrack
  private micSinceInput?: number
  private audio?: RTCRtpSender
  private binding?: { sender: RTCRtpSender; pending: Promise<void> }
  private mix?: {
    context: AudioContext
    output: MediaStreamAudioDestinationNode
    gain: GainNode
    keepAlive: GainNode | undefined
    tab?: MediaStreamAudioSourceNode
    mic?: MediaStreamAudioSourceNode
    hasPcm: boolean
    next: number
    playing: Set<AudioBufferSourceNode>
  }
  private audioEnabled = false
  private mic?: MediaStreamTrack
  private noiseReduction: LiveMicrophoneNoiseReduction = null
  private camera?: MediaStream
  private remote?: MediaStream
  private stopAudioStats?: () => void
  private uplinkTimer?: ReturnType<typeof setInterval>
  private micPeak = 0
  private lastMicSignal?: number
  private lastMicSample?: number
  // BidiGenerateContent video is a sequence of individual images. The
  // provider's 1 fps budget applies across source changes within one call.
  private lastJpegAt = -Infinity
  private polling?: () => void
  private version = 0
  private closed = false
  private ready = false
  private rtcAudioActive = false
  private finishing?: () => void
  private finalized = false
  private readonly interruptions = new Set<string>()
  private cancelSetup?: () => void
  private finishRecording?: () => void
  private segmentIndex = 0
  private readonly direct: boolean
  constructor(private readonly options: {
    callId: string; provider: string; model: string
    recording?: LocalVideoRecording | undefined
    mixShare?: (stream?: MediaStream) => void
    changed: (state: SourceState) => void
    badge: (model: string) => void
    playback: (stream: MediaStream | null) => void
    finished?: () => void
    failed: () => void
  }) {
    this.direct = options.provider === 'openai' && supportsLiveVideoInput('openai', options.model)
  }
  get usesRtc() { return this.direct || this.ready }
  get sendsAudioViaRtc() { return this.direct || this.rtcAudioActive }
  noteMicLevel(level: number) {
    if (!this.ready || !this.mic?.enabled) return
    this.micPeak = Math.max(this.micPeak, level)
    // The same onset as the local recording spans. No audio leaves the
    // renderer for this measurement. Don't infer silence without samples.
    const now = performance.now()
    if (level >= 0.035 && this.audio?.track === this.mic) this.micSinceInput ??= now
    if (level >= 0.035 || this.lastMicSample === undefined || now - this.lastMicSample >= LIVE_RTC_SAMPLE_MS) {
      this.lastMicSignal = now
    }
    this.lastMicSample = now
  }

  private watchUplink(sender: RTCRtpSender) {
    if (!sender.getStats) return
    let reading = false
    let previous: {
      mix: NonNullable<LiveVideoSession['mix']>
      mic: MediaStreamTrack
      at: number
      contextTime: number
      packetsSent: number | null
      energy: number | null
    } | undefined
    const uplink = new LiveAudioUplink()
    let stallStrikes = 0
    let lastQueue: { packets: number; delay: number } | undefined
    const sample = async () => {
      if (reading || this.audio !== sender) return
      void this.screenSender?.sample(this.options.callId)
      reading = true
      try {
        const track = sender.track
        const mix = this.mix
        const mic = this.mic
        const micPeak = Math.round(this.micPeak * 100)
        this.micPeak = 0
        const report = await sender.getStats()
        if (this.audio !== sender || sender.track !== track || mix !== this.mix || mic !== this.mic) {
          previous = undefined
          stallStrikes = 0
          return
        }
        let packetsSent: number | null = null
        let packetsLost: number | null = null
        let totalAudioEnergy: number | null = null
        let roundTripMs: number | undefined
        let sendQueueMs: number | undefined
        report.forEach(stat => {
          if (stat.kind !== 'audio') return
          if (stat.type === 'outbound-rtp') {
            packetsSent = stat.packetsSent ?? null
            if (packetsSent !== null && Number.isFinite(stat.totalPacketSendDelay)) {
              if (lastQueue && packetsSent > lastQueue.packets && stat.totalPacketSendDelay >= lastQueue.delay) {
                sendQueueMs = Math.round(1000 * (stat.totalPacketSendDelay - lastQueue.delay) / (packetsSent - lastQueue.packets))
              }
              lastQueue = { packets: packetsSent, delay: stat.totalPacketSendDelay }
            }
          }
          if (stat.type === 'remote-inbound-rtp') {
            packetsLost = stat.packetsLost ?? null
            if (Number.isFinite(stat.roundTripTime)) roundTripMs = Math.round(stat.roundTripTime * 1000)
          }
          if (stat.type === 'media-source') totalAudioEnergy = stat.totalAudioEnergy ?? null
        })
        const micEnabled = !!mic?.enabled
        if (!micEnabled || track !== mic) this.micSinceInput = undefined
        const source = !track ? 'none' : track === mic ? 'mic' : 'mix'
        const mixRunning = mix ? mix.context.state === 'running' : null
        let recoveredReason: 'clock_frozen' | 'zero_uplink_energy' | undefined
        if (source === 'mix' && mix && mixRunning && micEnabled && track === mix.output.stream.getAudioTracks()[0]) {
          const at = Date.now()
          const contextTime = mix.context.currentTime
          if (previous?.mix === mix && previous.mic === mic && at - previous.at >= 1_000) {
            const flatEnergy = totalAudioEnergy !== null && previous.energy !== null && totalAudioEnergy - previous.energy < 1e-6
            const stalledPackets = packetsSent !== null && previous.packetsSent !== null && packetsSent <= previous.packetsSent
            if (contextTime - previous.contextTime <= 0.01 && (totalAudioEnergy === null || flatEnergy)) {
              recoveredReason = 'clock_frozen'
            } else if (micPeak >= 12 && (stalledPackets || flatEnergy)) {
              if (++stallStrikes >= 2) recoveredReason = 'zero_uplink_energy'
            } else stallStrikes = 0
          } else stallStrikes = 0
          previous = { mix, mic, at, contextTime, packetsSent, energy: totalAudioEnergy }
        } else {
          previous = undefined
          stallStrikes = 0
        }
        // Recovery and subsequent samples cannot wait for diagnostic IPC.
        try {
          const encoding = uplink.sample(track, report)
          void window.workbench.liveVoiceMedia({
            type: 'rtc-audio-stats', callId: this.options.callId,
            source, micEnabled, micPeak, mixRunning, packetsSent, packetsLost, totalAudioEnergy,
            ...(Object.keys(encoding).length && { encoding }),
            ...(roundTripMs !== undefined && { roundTripMs }),
            ...(sendQueueMs !== undefined && { sendQueueMs }),
            ...(this.micSinceInput !== undefined && { micWithoutTranscriptMs: Math.round(performance.now() - this.micSinceInput) }),
            ...(recoveredReason ? { recoveredReason } : {}),
          }).catch(() => {})
        } finally {
          if (recoveredReason) {
            previous = undefined
            stallStrikes = 0
            this.disableAudio()
          }
        }
      } catch {
        previous = undefined
        stallStrikes = 0
      } finally { reading = false }
    }
    void sample()
    this.uplinkTimer = setInterval(() => void sample(), LIVE_RTC_SAMPLE_MS)
  }

  async microphone(stream?: MediaStream, outputLabel?: string) {
    this.micPeak = 0
    this.lastMicSample = this.lastMicSignal = undefined
    this.micSinceInput = undefined
    this.mic = stream?.getAudioTracks()[0]
    if (this.mic && this.options.provider === 'openai' && !this.direct) {
      // Track labels stay local. Headsets, dedicated standalone mics, virtual cables,
      // and streams already denoised by WebRTC keep server-side noise reduction disabled.
      const appliedNs = this.mic.getSettings?.()?.noiseSuppression
      const nextNoiseReduction = classifyLiveAudioCaptureProfile({
        inputLabel: this.mic.label ?? '',
        outputLabel,
        browserNoiseSuppressionApplied: typeof appliedNs === 'boolean' ? appliedNs : undefined,
      }).serverNoiseReduction
      if (nextNoiseReduction !== this.noiseReduction) {
        this.noiseReduction = nextNoiseReduction
        void window.workbench.liveVoiceMedia({ type: 'microphone', callId: this.options.callId,
          noiseReduction: nextNoiseReduction }).catch(() => {
          console.warn('[LiveVoice] Unable to update microphone processing')
        })
      }
    }
    if (this.rtcAudioActive) await this.bindRtcAudio()
    else if (this.direct && !this.peer) await this.connect()
    else if (!this.direct && this.mix?.context.state === 'running') this.options.mixShare?.(this.mix.output.stream)
  }

  // A MediaStreamDestination can still report a live track while its context has
  // stopped producing samples. Keep the original (possibly muted) mic in that case.
  private rtcAudioTrack(): MediaStreamTrack | null {
    const mix = this.mix
    if (mix && this.audioEnabled && (mix.tab || mix.hasPcm) && mix.context.state === 'running') {
      const track = mix.output.stream.getAudioTracks()[0]
      if (track && track.readyState !== 'ended') {
        if (mix.mic?.mediaStream?.getAudioTracks()[0] !== this.mic) {
          mix.mic?.disconnect()
          mix.mic = this.mic ? mix.context.createMediaStreamSource(new MediaStream([this.mic])) : undefined
          mix.mic?.connect(mix.output)
        }
        return track
      }
    }
    return this.mic ?? null
  }

  private async bindRtcAudio() {
    const sender = this.audio
    if (!sender) return
    // A late replaceTrack must not overwrite a newer microphone or a disabled mix.
    while (this.audio === sender) {
      if (this.binding?.sender === sender) {
        await this.binding.pending.catch(() => {})
        continue
      }
      const track = this.rtcAudioTrack()
      if (sender.track === track) return
      const binding = this.binding = { sender, pending: sender.replaceTrack(track) }
      try {
        await binding.pending
      } finally {
        if (this.binding === binding) this.binding = undefined
      }
      if (this.audio !== sender || this.rtcAudioTrack() === track) return
    }
  }

  private syncMix(mix: NonNullable<LiveVideoSession['mix']>) {
    if (this.closed || !this.rtcAudioActive || this.mix !== mix) return
    return this.bindRtcAudio().catch(() => {
      if (this.mix === mix && this.rtcAudioActive) this.disableAudio()
    })
  }

  private async ensureMix(): Promise<LiveVideoSession['mix']> {
    if (this.mix) return this.mix
    const context = new AudioContext()
    let installed = false
    try {
      const output = context.createMediaStreamDestination()
      const gain = context.createGain()
      gain.gain.value = 0.65
      gain.connect(output)
      // Keep Chromium pulling render quanta in the background without monitoring shared audio locally.
      const keepAlive = context.destination ? context.createGain() : undefined
      if (keepAlive) {
        keepAlive.gain.value = 0
        gain.connect(keepAlive)
        keepAlive.connect(context.destination)
      }
      const next = this.mix = { context, output, gain, keepAlive, hasPcm: false, next: 0, playing: new Set<AudioBufferSourceNode>() }
      installed = true
      context.onstatechange = () => { void this.syncMix(next) }
      const track = output.stream.getAudioTracks()[0]
      if (track) track.onended = () => { void this.syncMix(next) }
      if (context.state === 'suspended') {
        // A voice command may have no active gesture. Keep the microphone on its
        // original sender until the mixer is running, without gating video startup.
        await context.resume()
      }
      if (this.mix !== next) return
      if (!this.sendsAudioViaRtc) this.options.mixShare?.(output.stream)
      return this.mix === next ? next : undefined
    } catch (error) {
      if (installed && this.mix?.context !== context) return
      if (installed) await this.dropMix()
      else void context.close().catch(() => {})
      throw error
    }
  }

  async setShareAudio(enabled: boolean) {
    if (!this.camera || this.closed) return
    this.audioEnabled = enabled
    const tab = this.camera?.getAudioTracks?.()[0]
    if (tab) tab.enabled = enabled
    if (!enabled) return this.dropMix()
    const mix = await this.ensureMix()
    if (tab && mix && this.mix === mix && !mix.tab && this.audioEnabled && tab === this.camera?.getAudioTracks?.()[0]) {
      mix.tab = mix.context.createMediaStreamSource(new MediaStream([tab]))
      mix.tab.connect(mix.gain)
      if (this.rtcAudioActive) await this.bindRtcAudio()
    }
  }

  private async dropMix() {
    const previous = this.mix
    if (!previous) return
    this.mix = undefined
    previous.context.onstatechange = null
    const track = previous.output.stream.getAudioTracks()[0]
    if (track) track.onended = null
    previous.gain.gain.value = 0
    try {
      this.options.mixShare?.()
      if (this.rtcAudioActive) await this.bindRtcAudio()
    } finally {
      try { previous.keepAlive?.disconnect() } finally { void previous.context.close().catch(() => {}) }
    }
  }

  async watchAudio(pcm: string | null, sampleRate = 16000) {
    // A retired process capture can finish after the next picker gesture. Its
    // marker only flushes queued PCM, never the new microphone or tab graph.
    if (pcm === null && this.mix) {
      for (const node of this.mix.playing) node.stop()
      this.mix.playing.clear()
      this.mix.next = 0
      return
    }
    if (!pcm || !this.audioEnabled || !this.camera || this.closed) return
    const mix = await this.ensureMix()
    if (!mix || this.mix !== mix) return
    const { context, gain, playing } = mix
    const samples = new Int16Array(Uint8Array.from(atob(pcm), c => c.charCodeAt(0)).buffer)
    // Windows loopback pads silent intervals with zeroes. Preparing the graph
    // for a screen share alone must not switch the microphone onto that graph.
    if (!mix.hasPcm && this.options.provider === 'openai') {
      if (!samples.some(sample => sample !== 0)) return
      mix.hasPcm = true
      await this.syncMix(mix)
      if (this.mix !== mix) return
    }
    const source = context.createBufferSource()
    source.buffer = context.createBuffer(1, samples.length, sampleRate)
    source.buffer.getChannelData(0).set(Float32Array.from(samples, value => value / 32768))
    source.connect(gain)
    // Re-anchor an accumulated scheduling lead after device sleep or clock drift.
    if (mix.next - context.currentTime > Math.max(0.3, 3 * source.buffer.duration)) {
      for (const pending of playing) pending.stop()
      playing.clear()
      mix.next = context.currentTime
    }
    playing.add(source)
    source.onended = () => playing.delete(source)
    mix.next = Math.max(context.currentTime, mix.next)
    source.start(mix.next)
    mix.next += source.buffer.duration
  }

  command(command: Record<string, unknown>) {
    if (this.events?.readyState !== 'open' || this.finishing || this.finalized) return
    try { this.events.send(JSON.stringify(command)) } catch {
      console.warn('[LiveVoice] Unable to send Live data channel command')
      return
    }
    if (command.type === 'session.instructions.append' && typeof command.event_id === 'string') {
      this.interruptions.add(command.event_id)
    }
  }

  stopSharingForHangup() {
    ++this.version
    if (this.camera) {
      void this.video?.replaceTrack(null).catch(() => {})
      this.clearSource()
    }
  }

  /** Call after local speech drains. A manual hangup can always close the peer immediately. */
  finishPlayback(): Promise<void> {
    const events = this.events
    if (!this.ready || this.finalized || events?.readyState !== 'open') return Promise.resolve()
    return new Promise(resolve => {
      this.finishing = resolve
      try { events.send(JSON.stringify({ type: 'session.close' })) }
      catch { this.finishSession(false) }
    })
  }

  private finishSession(confirmed: boolean) {
    if (this.finalized) return
    this.finalized = true
    if (!confirmed) console.warn('[LiveVoice] Live closed without session.closed confirmation')
    const finish = this.finishing ?? this.options.finished
    this.finishing = undefined
    finish?.()
  }

  private async connect() {
    const { callId, playback, badge } = this.options
    const peer = this.peer = new RTCPeerConnection()
    try {
      const events = this.events = peer.createDataChannel('oai-events')
      this.audio = peer.addTransceiver('audio', { direction: 'sendrecv' }).sender
      this.video = peer.addTransceiver('video', { direction: 'sendonly' }).sender
      this.screenSender = new LiveScreenSender(this.video)
      peer.ontrack = ({ track, receiver }) => {
        if (this.peer !== peer || track.kind !== 'audio') { track.stop(); return }
        this.stopAudioStats?.()
        this.stopAudioStats = watchAudioReceiver(receiver)
        this.remote = new MediaStream([track])
        if (this.ready) playback(this.remote)
      }
      const started = new Promise<void>((resolve, reject) => {
        let starting = false
        let sessionStart: number | undefined
        let failed = false
        this.cancelSetup = () => reject(new Error('live_rtc_cancelled'))
        const fail = () => {
          if (this.peer !== peer || failed) return
          failed = true
          if (this.finalized) return
          if (this.finishing) { this.finishSession(false); return }
          if (this.ready) {
            if (this.direct) this.options.failed()
            else void this.select(null).catch(() => this.options.failed())
          }
          else reject(new Error('live_rtc_failed'))
        }
        events.onclose = fail
        events.onerror = fail
        peer.onconnectionstatechange = () => { if (peer.connectionState === 'failed') fail() }
        events.onmessage = ({ data }) => {
          if (this.peer !== peer || typeof data !== 'string') return
          let event: unknown
          try { event = JSON.parse(data) } catch { return }
          if (!event || typeof event !== 'object' || !('type' in event)) return
          if (event.type === 'session.instructions.appended' && 'client_event_id' in event
            && typeof event.client_event_id === 'string' && this.interruptions.delete(event.client_event_id)) return
          if (event.type === 'error') {
            const error = 'error' in event && event.error
            if (error && typeof error === 'object' && 'client_event_id' in error
              && typeof error.client_event_id === 'string' && this.interruptions.delete(error.client_event_id)) {
              console.warn('[LiveVoice] Live rejected the interruption instruction')
              return
            }
            fail()
            return
          }
          if (this.finalized) return
          const at = performance.now()
          const receivedAt = Date.now()
          if (event.type === 'session.started' && sessionStart === undefined) sessionStart = at
          if (event.type === 'session.input_transcript.delta' && 'delta' in event
            && typeof event.delta === 'string' && event.delta) this.micSinceInput = undefined
          const timed = event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta'
            || event.type === 'session.delegation.created'
          const micIdleMs = this.lastMicSignal !== undefined && this.lastMicSample !== undefined
            && at - this.lastMicSample < LIVE_RTC_SAMPLE_MS && this.mic?.enabled && this.audio?.track === this.mic
            ? Math.round(at - this.lastMicSignal) : undefined
          const timing = timed && sessionStart !== undefined
            ? { receivedAt, elapsedMs: Math.round(at - sessionStart), ...(micIdleMs !== undefined && { micIdleMs }) } : {}
          const forward = async () => {
            if (failed || this.peer !== peer) return
            const result = await window.workbench.liveVoiceMedia({ callId, type: 'rtc', event, ...timing })
            if (failed || this.peer !== peer) return
            if (result.command) this.command(result.command)
            return result
          }
          if (event.type === 'session.closed' || event.type === 'session.ended') {
            if (!this.ready) fail()
            else {
              // A final receipt can arrive on the close acknowledgement. Never hold up hangup for it.
              void forward().catch(() => {})
              this.finishSession(event.type === 'session.closed')
            }
            return
          }
          if (event.type !== 'session.started') {
            // Do not let a transcript overtake the host's handoff decision.
            if (starting && !this.ready) void started.then(forward).catch(fail)
            else void forward().catch(fail)
            return
          }
          if (starting) return
          starting = true
          const start = async () => {
            // Forwarding session.started retires the old socket. Keep it alive
            // until the new senders are bound, with only one microphone uplink.
            const videoTrack = this.camera?.getVideoTracks()[0]
            const checkTracks = () => {
              if (!this.direct && (!this.mic || this.mic.readyState === 'ended'
                || !videoTrack || videoTrack.readyState === 'ended')) throw new Error('live_track_unavailable')
            }
            checkTracks()
            if (videoTrack) await this.video!.replaceTrack(videoTrack)
            if (failed || this.peer !== peer) return
            this.rtcAudioActive = true
            if (this.mix) this.options.mixShare?.()
            await this.bindRtcAudio()
            if (failed || this.peer !== peer) return
            checkTracks()
            const result = await forward()
            if (!result || failed || this.peer !== peer) return
            this.ready = true
            if (this.audio) {
              void prioritizeSpeech(this.audio)
              this.watchUplink(this.audio)
            }
            this.screenSender?.bind(this.sharedTrack)
            if (this.remote) playback(this.remote)
            if (result.model) badge(result.model)
            resolve()
          }
          void start().catch(fail)
        }
      })
      void started.catch(() => {})
      const offer = await peer.createOffer()
      await peer.setLocalDescription(offer)
      if (!offer.sdp || this.peer !== peer) throw new Error('live_offer_invalid')
      const { sdp } = await window.workbench.liveVoiceMedia({ callId, type: 'offer', sdp: offer.sdp, drainOnHangup: true })
      if (!sdp || this.peer !== peer) throw new Error('live_answer_invalid')
      await peer.setRemoteDescription({ type: 'answer', sdp })
      await started
      this.cancelSetup = undefined
    } catch (error) {
      if (this.peer === peer) await this.returnToAudio()
      throw error
    }
  }

  private async returnToAudio() {
    try {
      this.closePeer()
    } finally {
      // Also discard an accepted offer when setup failed before session.started.
      if (!this.direct) await window.workbench.liveVoiceMedia({ callId: this.options.callId, type: 'audio-only' })
    }
  }

  private closePeer() {
    if (this.ready && !this.finishing && !this.finalized && this.events?.readyState === 'open') {
      try { this.events.send(JSON.stringify({ type: 'session.close' })) } catch { /* Peer already closing. */ }
    }
    this.finishing?.()
    this.finishing = undefined
    this.finalized = false
    this.interruptions.clear()
    this.stopAudioStats?.()
    this.stopAudioStats = undefined
    clearInterval(this.uplinkTimer)
    this.uplinkTimer = undefined
    this.micPeak = 0
    this.lastMicSample = this.lastMicSignal = undefined
    const peer = this.peer
    this.peer = undefined
    this.cancelSetup?.()
    this.cancelSetup = undefined
    this.events?.close()
    this.events = undefined
    this.binding = undefined
    this.audio = this.video = undefined
    this.screenSender?.unbind()
    this.screenSender = undefined
    this.micSinceInput = undefined
    this.ready = false
    this.rtcAudioActive = false
    if (!this.direct && this.mix && !this.closed && this.camera) {
      this.mix.mic?.disconnect()
      delete this.mix.mic
      this.options.mixShare?.(this.mix.output.stream)
    }
    if (this.remote) this.options.playback(null)
    release(this.remote)
    this.remote = undefined
    peer?.close()
  }

  private guideUpdate?: (patch: LiveGuidePatch) => void

  applyGuides(patch: LiveGuidePatch) { this.guideUpdate?.(patch) }

  private frames(stream: MediaStream, target: LiveVideoSource) {
    const gate = target.kind !== 'camera'
    const rtc = this.options.provider === 'openai'
    if (rtc && !window.workbench.pushLiveVideoFrameTap) return
    const source = document.createElement('video')
    source.srcObject = stream
    source.muted = true
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('live_canvas_unavailable')
    const hd = document.createElement('canvas')
    const hdContext = hd.getContext('2d')
    const jpegMotion = gate && !rtc ? new ScreenMotion() : undefined
    const guideKey = target.kind === 'screen' || target.kind === 'window' ? crypto.randomUUID() : undefined
    let guide: { image: HTMLImageElement; box: NonNullable<LiveGuidePatch['box']> } | undefined
    let revision = 0
    let dirty = false
    let painted: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; track: MediaStreamTrack } | undefined
    let lastPaint = -Infinity
    let unavailable = false
    const paint = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
      if (!guide) return
      const [x, y, width, height] = guide.box
      ctx.drawImage(guide.image, x * w, y * h, width * w, height * h)
    }
    // Preserve the raw preview and recording, and use the raw sender outside
    // annotated intervals. Never copy a 4K canvas at the monitor refresh rate.
    const renderRtc = (now: number) => {
      if (!rtc || unavailable || !this.video || !this.sharedTrack || (!dirty && now - lastPaint < 1000 / MAX_SCREEN_FPS)) return
      if (!guide) {
        if (painted) {
          painted.track.stop()
          painted = undefined
          void this.video.replaceTrack(this.sharedTrack).catch(() => {
            if (this.camera === stream && !painted) this.options.failed()
          })
          this.screenSender?.bind(this.sharedTrack)
        }
        return
      }
      const ratio = Math.min(1, SCREEN_LONG_EDGE / Math.max(source.videoWidth, source.videoHeight))
      const w = Math.max(1, Math.round(source.videoWidth * ratio))
      const h = Math.max(1, Math.round(source.videoHeight * ratio))
      if (!painted) {
        const output = document.createElement('canvas')
        output.width = w
        output.height = h
        const ctx = output.getContext('2d')
        if (!ctx || !output.captureStream) return
        let track: MediaStreamTrack | undefined
        try { track = output.captureStream(MAX_SCREEN_FPS).getVideoTracks()[0] } catch { /* Keep the raw video and HD tap available. */ }
        if (!track) {
          unavailable = true
          console.warn('[LiveVoice] Screen guide capture unavailable')
          return
        }
        painted = { canvas: output, ctx, track }
        void this.video.replaceTrack(track).then(() => {
          if (this.camera === stream && painted?.track === track) this.screenSender?.bind(track)
        }).catch(() => {
          track.stop()
          if (this.camera === stream && painted?.track === track) {
            painted = undefined
            unavailable = true
            this.screenSender?.bind(this.sharedTrack)
            console.warn('[LiveVoice] Could not attach screen guides')
          }
        })
      }
      const { canvas: output, ctx } = painted
      if (output.width !== w || output.height !== h) { output.width = w; output.height = h }
      ctx.drawImage(source, 0, 0, w, h)
      paint(ctx, w, h)
      lastPaint = now
    }
    let previous: Uint32Array | undefined
    let sending = false
    let checkedAt = -Infinity
    let pendingChange = false
    let wasIdle = false
    const tick = async () => {
      if (sending || !source.videoWidth || !source.videoHeight || stream !== this.camera) return
      const now = performance.now()
      if (gate && rtc) {
        if (guide || painted) renderRtc(now)
        this.screenSender?.observeFrame(source, now, painted?.canvas)
      }
      // Detect motion independently of network pacing. Wake a quiet screen
      // immediately, but don't turn local HD taps into extra provider traffic.
      const fps = jpegMotion?.sample(source, now)
      const idle = fps === 1
      const awake = wasIdle && !idle
      wasIdle = idle
      const jpegInterval = this.options.provider === 'doubao_voice' ? DOUBAO_JPEG_INTERVAL_MS : LIVE_JPEG_INTERVAL_MS
      const jpegReady = !rtc && now - this.lastJpegAt >= jpegInterval
      if (!dirty && !awake && !(pendingChange && jpegReady) && now - checkedAt < (idle ? 1000 : 500)) return
      checkedAt = now
      const guidesChanged = dirty
      dirty = false
      const edge = this.options.provider === 'doubao_voice' ? 1280 : 1024
      const ratio = Math.min(1, edge / Math.max(source.videoWidth, source.videoHeight))
      canvas.width = Math.round(source.videoWidth * ratio)
      canvas.height = Math.round(source.videoHeight * ratio)
      context.drawImage(source, 0, 0, canvas.width, canvas.height)
      paint(context, canvas.width, canvas.height)
      let changed = true
      if (gate) {
        const pixels = new Uint32Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
        changed = guidesChanged || previous?.length !== pixels.length || pixels.some((v, i) => v !== previous![i])
        if (changed) previous = pixels
      }
      if (!rtc && changed) pendingChange = true
      if (!changed && !(jpegReady && pendingChange)) return
      sending = true
      try {
        if (changed && hdContext && window.workbench.pushLiveVideoFrameTap) {
          // 为按需观察、任务交接和标注保留独立高清帧（16:9 下最高 1920×1080）。
          // 从原始画面取样，坐标以这张图的实际宽高为准，不提高通话推流分辨率。
          const hdRatio = Math.min(1, 1920 / Math.max(source.videoWidth, source.videoHeight))
          hd.width = Math.max(1, Math.round(source.videoWidth * hdRatio))
          hd.height = Math.max(1, Math.round(source.videoHeight * hdRatio))
          hdContext.drawImage(source, 0, 0, hd.width, hd.height)
          paint(hdContext, hd.width, hd.height)
          window.workbench.pushLiveVideoFrameTap({ callId: this.options.callId, ...(guideKey && { guideKey }),
            ...(target.kind === 'browser' && { tabAudioAvailable: !!stream.getAudioTracks?.().length }), frame: {
            sourceKind: target.kind === 'browser' ? 'tab' : target.kind, title: target.name,
            width: hd.width, height: hd.height, capturedAt: Date.now(),
            mimeType: 'image/jpeg', data: hd.toDataURL('image/jpeg', 0.88).split(',')[1]!,
          } })
        }
        // No FIFO of old screenshots. On the next available slot encode
        // only the current canvas, including a last change that has settled.
        if (!jpegReady || !pendingChange) return
        pendingChange = false
        const data = encodeFrame(canvas, this.options.provider)
        this.lastJpegAt = performance.now()
        const reply = await window.workbench.liveVoiceMedia({ type: 'frame', callId: this.options.callId, data })
        if (stream === this.camera && reply.model && reply.model !== this.options.model) this.options.badge(reply.model)
      } catch { if (stream === this.camera) await this.select(null).catch(() => this.options.failed()) }
      finally { sending = false }
    }
    if (guideKey) this.guideUpdate = patch => {
      if (patch.key !== guideKey || stream !== this.camera) return
      const version = ++revision
      const apply = (next: typeof guide) => {
        if (stream !== this.camera || version !== revision) return
        guide = next
        dirty = true
        void tick()
      }
      const box = patch.box
      if (!patch.png || !box) return apply(undefined)
      const image = new Image()
      image.onload = () => apply({ image, box })
      image.onerror = () => apply(undefined)
      image.src = 'data:image/png;base64,' + patch.png
    }
    // Observe incoming changes promptly. The timer also lets an idle capture
    // settle to 1 fps when the OS stops producing duplicate frames.
    let callback: number | undefined
    const next = () => {
      if (stream !== this.camera) return
      void tick()
      callback = source.requestVideoFrameCallback(next)
    }
    if (gate && typeof source.requestVideoFrameCallback === 'function') callback = source.requestVideoFrameCallback(next)
    const timer = setInterval(() => void tick(), 500)
    this.polling = () => {
      this.guideUpdate = undefined
      revision++
      painted?.track.stop()
      clearInterval(timer)
      if (callback !== undefined) source.cancelVideoFrameCallback(callback)
      source.srcObject = null
    }
    void source.play().then(tick).catch(() => { if (stream === this.camera) void this.select(null) })
  }

  private clearSource() {
    this.sharedTrack = undefined
    this.screenSender?.unbind()
    this.finishRecording?.()
    this.finishRecording = undefined
    if (this.camera) window.workbench?.pushLiveVideoFrameTap?.({ callId: this.options.callId, frame: null })
    this.audioEnabled = false
    if (this.mix) void this.dropMix().catch(() => {})
    this.polling?.()
    this.polling = undefined
    release(this.camera)
    this.camera = undefined
    this.options.changed({ videoSource: null, videoStream: null, shareAudioEnabled: false })
  }

  private disableAudio() {
    void this.setShareAudio(false).catch(() => {})
    void window.workbench.controlLiveIsland?.({ type: 'set-share-audio', callId: this.options.callId, enabled: false })?.catch(() => {})
  }

  async select(source: LiveVideoSource | null, voiceToken?: string) {
    if (this.finishing || this.finalized) return
    const { callId, provider, model } = this.options
    const version = ++this.version
    const wasSharing = !!this.camera
    this.clearSource()
    if (!source || this.closed) {
      void window.workbench.liveVideoSources({ callId, source: null }).catch(() => {})
      if (!this.closed && wasSharing && provider !== 'openai') {
        const reply = await window.workbench.liveVoiceMedia({ callId, type: 'audio-only' })
        if (this.version === version) this.options.badge(reply.model ?? model)
      }
      void this.video?.replaceTrack(null).catch(() => {})
      if (!this.direct && this.peer) {
        await this.returnToAudio()
        if (this.version !== version) return
        this.options.badge(model)
      }
      return
    }
    try {
      if (!this.direct && this.peer && !this.ready) {
        await this.returnToAudio()
        if (this.closed || version !== this.version) return
      }
      await window.workbench.liveVideoSources({ callId, source, ...(voiceToken ? { voiceToken } : {}) })
      if (this.closed || version !== this.version) return
      const stream = source.kind === 'camera'
        ? await navigator.mediaDevices.getUserMedia({
            video: source.id === 'default' ? true : { deviceId: { exact: source.id } },
            audio: false,
          })
        : source.kind === 'browser'
          ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).catch(async error => {
              if (voiceToken || this.closed || version !== this.version) throw error
              return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
            })
          : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).catch(async error => {
              if (!voiceToken || this.closed || version !== this.version || navigator.userActivation?.isActive
                || !(error instanceof Error) || !['InvalidStateError', 'NotAllowedError'].includes(error.name)) throw error
              await window.workbench.liveVideoSources({ callId, source, voiceToken, desktopFallback: true })
              if (this.closed || version !== this.version) throw error
              const video: MediaTrackConstraints & { mandatory: { chromeMediaSource: string; chromeMediaSourceId: string } } = {
                mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.id },
              }
              return navigator.mediaDevices.getUserMedia({ audio: false, video })
            })
      if (this.closed || version !== this.version) { release(stream); return }
      this.camera = stream
      const track = stream.getVideoTracks()[0]
      if (!track) throw new Error('live_track_unavailable')
      if (source.kind !== 'camera') this.sharedTrack = track
      track.onended = () => { if (stream === this.camera) void this.select(null) }
      // A tab may supply audio in the same display grant. Keep it muted and
      // disconnected until the user turns on audio for this specific source.
      for (const audio of stream.getAudioTracks?.() ?? []) audio.enabled = false
      this.options.changed({ videoSource: source, videoStream: stream, shareAudioEnabled: false })
      if (provider === 'openai') {
        if (!this.peer) await this.connect()
        else if (stream === this.camera) {
          await this.video?.replaceTrack(track)
          if (stream === this.camera) this.screenSender?.bind(this.sharedTrack)
        }
      }
      if (stream === this.camera) {
        this.frames(stream, source)
        const tab = source.kind === 'browser' && stream.getAudioTracks?.()[0]
        if (tab) tab.onended = () => { if (this.camera === stream) this.disableAudio() }
        if (this.options.recording) {
          this.finishRecording = recordSharedVideo(this.options.recording, source, stream, ++this.segmentIndex)
        }
      }
    } catch (error) {
      if (this.closed || version !== this.version) return
      await this.select(null)
      throw error
    } finally {
      if (version === this.version) void window.workbench.liveVideoSources({ callId, source: null }).catch(() => {})
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.stopSharingForHangup()
    this.closePeer()
    void window.workbench?.liveVideoSources?.({ callId: this.options.callId, source: null }).catch(() => {})
  }
}
