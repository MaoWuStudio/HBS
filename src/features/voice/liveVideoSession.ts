// SPDX-License-Identifier: MPL-2.0
import { encodeLiveJpeg, LiveFrameScheduler, liveFrameSize } from '@shared/live/liveFrameScheduler'
import type { LiveVideoProfile } from '@shared/providers/capabilities/liveVideo'
import { liveVideoProfile } from '@shared/providers/capabilities/realtimeVoice'
import { resolveLiveTransportCapabilities, type LiveTransportCapabilities } from '@shared/contracts/modalityRouting'
import { LIVE_HANGUP_SETTLE_MS, LIVE_RTC_SAMPLE_MS, type LiveGuidePatch, type LiveMicrophoneNoiseReduction, type LiveVideoSource } from '@shared/contracts/voiceRouting'
import { decodeBase64Pcm16ToFloat32, PcmBufferQueue } from './liveAudioBridge'
import { startRtcUplinkMonitor } from './liveAudioUplink'
import { LiveFrameChanges } from './liveFrameChanges'
import { LiveScreenSender } from './liveScreenSender'
import { recordSharedVideo, type LocalVideoRecording } from './liveVideoRecording'
import { classifyLiveAudioCaptureProfile } from './audioDeviceProfile'

const RTC_HD_TAP_POLL_MS = 500

function encodeFrame(canvas: HTMLCanvasElement, profile: LiveVideoProfile) {
  let small: HTMLCanvasElement | undefined
  return encodeLiveJpeg(profile, canvas.width, canvas.height, (quality, width, height) => {
    if (width === canvas.width && height === canvas.height) return canvas.toDataURL('image/jpeg', quality).split(',')[1]!
    small ??= document.createElement('canvas')
    small.width = width
    small.height = height
    const context = small.getContext('2d')
    if (!context) throw new Error('live_frame_invalid')
    context.drawImage(canvas, 0, 0, width, height)
    return small.toDataURL('image/jpeg', quality).split(',')[1]!
  })
}

type SourceState = { shareAudioEnabled: boolean; videoSource: LiveVideoSource | null; videoStream: MediaStream | null }

export function hasLiveVideoTrack(stream?: MediaStream | null): stream is MediaStream {
  return !!stream && stream.active !== false && !!stream.getVideoTracks?.().some(track => track.readyState !== 'ended')
}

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
    queue: PcmBufferQueue
  }
  private audioEnabled = false
  private mic?: MediaStreamTrack
  private noiseReduction: LiveMicrophoneNoiseReduction = null
  private camera?: MediaStream
  private remote?: MediaStream
  private stopUplinkMonitor?: () => void
  private micPeak = 0
  private lastMicSignal?: number
  private lastMicSample?: number
  private zeroSince?: number
  // Keep the call clock across switches between desktop, tab and camera.
  private readonly framesClock = new LiveFrameScheduler()
  private readonly profile: LiveVideoProfile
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
  private readonly capabilities: LiveTransportCapabilities
  private readonly direct: boolean
  constructor(private readonly options: {
    callId: string; provider: string; model: string; duplexRtc?: boolean | undefined
    videoLimits?: import('@shared/contracts/voiceRouting').LiveVoiceStartResultDto['videoLimits']
    localVideoCandidateFps?: number | undefined
    localVideoChanges?: boolean | undefined
    recording?: LocalVideoRecording | undefined
    mixShare?: (stream?: MediaStream) => void
    changed: (state: SourceState) => void
    frameState?: (stream: MediaStream, state: 'ready' | 'sending') => void
    badge: (model: string) => void
    playback: (stream: MediaStream | null) => void
    inputIssue?: (issue: 'weak' | 'stalled' | null) => void
    finished?: () => void
    failed: () => void
  }) {
    const defaults = liveVideoProfile(options.provider, options.model, options.duplexRtc)
    this.profile = {
      ...defaults, maxFps: options.videoLimits?.maxVideoFps ?? defaults.maxFps,
      longEdge: options.videoLimits?.maxVideoLongEdge ?? defaults.longEdge,
    }
    this.capabilities = resolveLiveTransportCapabilities({
      provider: options.provider,
      model: options.model,
      duplexRtc: options.duplexRtc,
    })
    this.direct = this.capabilities.directRtc
  }
  get usesRtc() { return this.direct || this.ready }
  get sendsAudioViaRtc() { return this.direct || this.rtcAudioActive }
  noteMicLevel(level: number) {
    if (!this.ready) return
    if (!this.mic?.enabled || this.mic.muted) {
      this.micPeak = 0
      this.micSinceInput = this.lastMicSample = this.lastMicSignal = this.zeroSince = undefined
      return
    }
    this.micPeak = Math.max(this.micPeak, level)
    // The same onset as the local recording spans. No audio leaves the
    // renderer for this measurement. Don't infer silence without samples.
    const now = performance.now()
    if (level >= 0.035 && this.audio?.track === this.mic) this.micSinceInput ??= now
    const gap = this.lastMicSample === undefined || now - this.lastMicSample >= LIVE_RTC_SAMPLE_MS
    // Distinguish digital silence from a quiet speaker and from a missing meter.
    if (level !== 0 || gap || this.audio?.track !== this.mic) this.zeroSince = undefined
    if (level === 0 && this.audio?.track === this.mic) this.zeroSince ??= now
    if (level >= 0.035 || gap) {
      this.lastMicSignal = now
    }
    this.lastMicSample = now
  }

  private watchUplink(sender: RTCRtpSender) {
    this.stopUplinkMonitor?.()
    this.stopUplinkMonitor = startRtcUplinkMonitor({
      callId: this.options.callId,
      sender,
      isActive: () => this.audio === sender,
      getMix: () => this.mix,
      getMic: () => this.mic,
      consumeMicPeak: () => {
        const peak = this.micPeak
        this.micPeak = 0
        return peak
      },
      getMicTiming: () => ({
        lastSample: this.lastMicSample,
        lastSignal: this.lastMicSignal,
        sinceInput: this.micSinceInput,
      }),
      clearMicSinceInput: () => { this.micSinceInput = undefined },
      onTick: () => {
        const camera = this.camera
        void this.screenSender?.sample(this.options.callId).then(sent => {
          if (sent && camera && camera === this.camera) this.options.frameState?.(camera, 'sending')
        })
      },
      onInputIssue: this.options.inputIssue,
      onRecover: () => this.disableAudio(),
    })
  }

  async microphone(stream?: MediaStream, outputLabel?: string) {
    this.micPeak = 0
    this.lastMicSample = this.lastMicSignal = this.zeroSince = undefined
    this.micSinceInput = undefined
    this.mic = stream?.getAudioTracks()[0]
    if (this.mic && this.capabilities.supportsServerNoiseReduction) {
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
      const next = this.mix = { context, output, gain, keepAlive, hasPcm: false, queue: new PcmBufferQueue() }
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
    previous.queue.clear()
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
      this.mix.queue.clear()
      return
    }
    if (!pcm || !this.audioEnabled || !this.camera || this.closed) return
    const mix = await this.ensureMix()
    if (!mix || this.mix !== mix) return
    const samples = decodeBase64Pcm16ToFloat32(pcm)
    // Windows loopback pads silent intervals with zeroes. Preparing the graph
    // for a screen share alone must not switch the microphone onto that graph.
    if (!mix.hasPcm && this.capabilities.usesRtcVideo) {
      if (!samples.some(sample => sample !== 0)) return
      mix.hasPcm = true
      await this.syncMix(mix)
      if (this.mix !== mix) return
    }
    mix.queue.enqueue(mix.context, mix.gain, samples, sampleRate)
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

  private completeSession() {
    this.events?.send(JSON.stringify(this.options.duplexRtc ? { event_type: 'interaction.complete' } : { type: 'session.close' }))
  }

  /** Request the provider's terminal receipt independently of audio playback. */
  finishPlayback(): Promise<void> {
    const events = this.events
    if (!this.ready || this.finalized || events?.readyState !== 'open') return Promise.resolve()
    return new Promise(resolve => {
      this.finishing = resolve
      try { this.completeSession() }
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
      const { duplexRtc } = this.options
      const events = this.events = peer.createDataChannel(duplexRtc ? 'events' : 'oai-events')
      this.audio = peer.addTransceiver('audio', { direction: 'sendrecv' }).sender
      this.video = peer.addTransceiver('video', { direction: 'sendonly' }).sender
      this.screenSender = new LiveScreenSender(this.video, this.profile)
      peer.ontrack = ({ track }) => {
        if (this.peer !== peer || track.kind !== 'audio') { track.stop(); return }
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
        const ready = () => {
          this.ready = true
          if (this.audio) {
            void prioritizeSpeech(this.audio)
            this.watchUplink(this.audio)
          }
          this.screenSender?.bind(this.sharedTrack)
          if (this.remote) playback(this.remote)
          resolve()
        }
        events.onclose = fail
        events.onerror = fail
        peer.onconnectionstatechange = () => { if (peer.connectionState === 'failed') fail() }
        if (duplexRtc) {
          // REST already created the interaction. The channel opening, not an
          // OpenAI session event, is the boundary for the single audio uplink.
          const start = () => {
            if (starting || failed || this.peer !== peer) return
            starting = true
            void (async () => {
              this.rtcAudioActive = true
              await this.bindRtcAudio()
              if (failed || this.peer !== peer) return
              await window.workbench.liveVoiceMedia({ callId, type: 'rtc-open' })
              if (failed || this.peer !== peer) return
              ready()
            })().catch(fail)
          }
          const receive = ({ data }: MessageEvent) => {
            if (this.peer !== peer || this.finalized) return
            let event: unknown
            if (typeof data !== 'string' && !(data instanceof ArrayBuffer)) return
            try { event = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)) }
            catch { fail(); return }
            if (!event || typeof event !== 'object' || !('event_type' in event)) return
            const terminal = event.event_type === 'interaction.completed' || event.event_type === 'interaction.cancelled'
            void started.then(async () => {
              if (failed || this.peer !== peer) return
              await window.workbench.liveVoiceMedia({ callId, type: 'rtc', event })
              if (terminal && this.peer === peer) this.finishSession(true)
            }).catch(fail)
          }
          // Gemini can create its own "events" channel alongside the offerer's.
          // Listen on both, but only use one open channel for outgoing commands.
          const channels = new Set<RTCDataChannel>()
          const attach = (channel: RTCDataChannel) => {
            if (this.peer !== peer || channel.label !== 'events' || channels.has(channel)) return
            channels.add(channel)
            channel.binaryType = 'arraybuffer'
            channel.onmessage = receive
            channel.onerror = fail
            channel.onclose = () => {
              channels.delete(channel)
              if (this.peer !== peer || this.events !== channel) return
              this.events = Array.from(channels).find(other => other.readyState === 'open')
              if (!this.events) fail()
            }
            const open = () => {
              if (this.peer !== peer) return
              this.events = channel
              start()
            }
            channel.onopen = open
            if (channel.readyState === 'open') open()
          }
          attach(events)
          peer.ondatachannel = ({ channel }) => attach(channel)
          return
        }
        events.onmessage = ({ data }) => {
          if (this.peer !== peer || typeof data !== 'string') return
          let event: unknown
          try { event = JSON.parse(data) } catch { return }
          if (!event || typeof event !== 'object' || !('type' in event)) return
          if (this.closed && event.type !== 'session.closed' && event.type !== 'session.ended' && event.type !== 'error') return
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
          const delegation = event.type === 'session.delegation.created' || event.type === 'response.function_call_arguments.done'
          const timed = delegation || event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta'
          // During RTC the meter still observes the microphone before shared
          // audio is mixed in. Use it for turn-taking, never to verify captions
          // that may have come from the shared media.
          const micIdleMs = this.lastMicSignal !== undefined && this.lastMicSample !== undefined
            && at - this.lastMicSample < LIVE_RTC_SAMPLE_MS && this.mic?.enabled && !this.mic.muted
            && (this.audio?.track === this.mic || (delegation && this.rtcAudioActive))
            ? Math.round(at - this.lastMicSignal) : undefined
          const micSilent = this.mic && this.audio?.track === this.mic && (!this.mic.enabled || this.mic.muted || this.mic.readyState === 'ended'
            || micIdleMs !== undefined && this.zeroSince !== undefined && at - this.zeroSince >= LIVE_RTC_SAMPLE_MS)
          const timing = timed && sessionStart !== undefined
            ? { receivedAt, elapsedMs: Math.round(at - sessionStart), ...(micIdleMs !== undefined && { micIdleMs }),
                ...(micSilent && { micSilent: true }) } : {}
          const micSignal = this.lastMicSignal
          const forward = async () => {
            if (failed || this.peer !== peer) return
            const result = await window.workbench.liveVoiceMedia({ callId, type: 'rtc', event, ...timing })
            if (failed || this.peer !== peer) return
            if (result.command) {
              // The mic can pick up a continuation before the next caption reaches the host.
              const resumed = result.optionalAcknowledgement && this.lastMicSignal !== micSignal
                && this.lastMicSignal !== undefined && this.mic?.enabled && !this.mic.muted && this.rtcAudioActive
              this.command(resumed ? { ...result.command, type: 'session.thinking.append' } : result.command)
            }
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
            ready()
            if (result.model) badge(result.model)
          }
          void start().catch(fail)
        }
      })
      void started.catch(() => {})
      if (duplexRtc) await this.bindRtcAudio()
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
      try { this.completeSession() } catch { /* Peer already closing. */ }
    }
    this.finishing?.()
    this.finishing = undefined
    this.finalized = false
    this.interruptions.clear()
    this.stopUplinkMonitor?.()
    this.stopUplinkMonitor = undefined
    this.options.inputIssue?.(null)
    this.micPeak = 0
    this.lastMicSample = this.lastMicSignal = this.zeroSince = undefined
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
  private frameRefresh?: (requestId: string) => void

  applyGuides(patch: LiveGuidePatch) { this.guideUpdate?.(patch) }

  refreshFrame(requestId: string) {
    if (this.frameRefresh) this.frameRefresh(requestId)
    else window.workbench?.pushLiveVideoFrameTap?.({ callId: this.options.callId, refreshId: requestId, unchanged: true })
  }

  private frames(stream: MediaStream, target: LiveVideoSource) {
    const gate = target.kind !== 'camera'
    const { profile, framesClock } = this
    const rtc = !profile.jpeg
    // Local HD observations can run faster than the JPEG wire. Do not cap a
    // higher-rate profile at the default desktop polling frequency.
    // A local audio-paced adapter replaces its pending JPEG in memory.
    // Keep that sampling clock separate from provider and recording limits.
    const history = gate && this.options.localVideoChanges ? new LiveFrameChanges() : undefined
    const candidateFps = history ? 10 : this.options.localVideoCandidateFps
    const sampling = candidateFps ? { ...profile, maxFps: Math.min(candidateFps, this.options.videoLimits?.maxVideoFps ?? Infinity) } : profile
    const pollMs = rtc ? RTC_HD_TAP_POLL_MS : Math.min(RTC_HD_TAP_POLL_MS, 1000 / sampling.maxFps)
    if (rtc && !window.workbench.pushLiveVideoFrameTap) return
    const source = document.createElement('video')
    source.srcObject = stream
    source.muted = true
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('live_canvas_unavailable')
    const hd = document.createElement('canvas')
    const hdContext = hd.getContext('2d')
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
      if (!rtc || unavailable || !this.video || !this.sharedTrack || (!dirty && now - lastPaint < 1000 / profile.maxFps)) return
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
      const { width: w, height: h } = liveFrameSize(profile, source.videoWidth, source.videoHeight)
      if (!painted) {
        const output = document.createElement('canvas')
        output.width = w
        output.height = h
        const ctx = output.getContext('2d')
        if (!ctx || !output.captureStream) return
        let track: MediaStreamTrack | undefined
        try { track = output.captureStream(profile.maxFps).getVideoTracks()[0] } catch { /* Keep the raw video and HD tap available. */ }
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
    let sourceWidth = 0
    let sourceHeight = 0
    let firstFrame = true
    let firstSend = true
    let sending = false
    let checkedAt = -Infinity
    let pendingChange = false
    let nextSlot: ReturnType<typeof setTimeout> | undefined
    const pendingRefreshes: string[] = []
    const ackUnchanged = (ids: readonly string[]) => {
      for (const refreshId of ids) {
        window.workbench.pushLiveVideoFrameTap?.({ callId: this.options.callId, refreshId, unchanged: true })
      }
    }
    const tick = async (refreshId?: string) => {
      if (refreshId) pendingRefreshes.push(refreshId)
      if (sending) return
      if (!source.videoWidth || !source.videoHeight || stream !== this.camera) {
        if (pendingRefreshes.length) ackUnchanged(pendingRefreshes.splice(0))
        return
      }
      const forced = pendingRefreshes.length > 0
      const now = performance.now()
      if (gate && rtc) {
        if (guide || painted) renderRtc(now)
        this.screenSender?.observeFrame(source, now, painted?.canvas)
      }
      history?.expire(now)
      const jpegReady = !rtc && !framesClock.waitMs(now)
      if (!forced && !dirty && !(pendingChange && (jpegReady || nextSlot === undefined)) && now - checkedAt < pollMs) return
      checkedAt = now
      const guidesChanged = dirty
      dirty = false
      if (sourceWidth !== source.videoWidth || sourceHeight !== source.videoHeight || guidesChanged) {
        // The scaled canvas can be the same size after a DPI or resolution change.
        sourceWidth = source.videoWidth
        sourceHeight = source.videoHeight
        history?.clear()
        previous = undefined
      }
      const size = liveFrameSize(profile, source.videoWidth, source.videoHeight)
      canvas.width = size.width
      canvas.height = size.height
      context.drawImage(source, 0, 0, canvas.width, canvas.height)
      paint(context, canvas.width, canvas.height)
      let changed = true
      if (gate) {
        const pixels = new Uint32Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
        if (guidesChanged || !previous || previous.length !== pixels.length) {
          changed = true
        } else {
          changed = false
          for (let i = 0; i < pixels.length; i++) {
            if (pixels[i] !== previous[i]) { changed = true; break }
          }
        }
        if (changed) previous = pixels
      }
      if (!changed && pendingRefreshes.length) ackUnchanged(pendingRefreshes.splice(0))
      if (!rtc && changed) pendingChange = true
      if (!changed && !pendingChange) return
      const refreshIds = changed && pendingRefreshes.length ? pendingRefreshes.splice(0) : []
      let refreshDelivered = false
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
          const capturedAt = Date.now()
          // Only use async toBlob in real browser engines (jsdom exposes a no-op toBlob stub).
          let encodedHd: string | null
          if (typeof OffscreenCanvas === 'function' && typeof hd.toBlob === 'function') {
            const blob = await new Promise<Blob | null>(resolve => hd.toBlob(resolve, 'image/jpeg', 0.88))
            encodedHd = blob ? new Uint8Array(await blob.arrayBuffer()).toBase64() : null
          } else {
            encodedHd = hd.toDataURL('image/jpeg', 0.88).split(',')[1] ?? null
          }
          if (stream !== this.camera) {
            if (refreshIds.length) ackUnchanged(refreshIds)
            refreshDelivered = true
            return
          }
          if (encodedHd) {
            window.workbench.pushLiveVideoFrameTap({ callId: this.options.callId, ...(guideKey && { guideKey }),
              ...(refreshIds[0] && { refreshId: refreshIds[0] }),
              ...(target.kind === 'browser' && { tabAudioAvailable: !!stream.getAudioTracks?.().length }), frame: {
              sourceKind: target.kind === 'browser' ? 'tab' : target.kind, title: target.name,
              width: hd.width, height: hd.height, capturedAt,
              mimeType: 'image/jpeg', data: encodedHd,
            } })
            if (refreshIds.length > 1) ackUnchanged(refreshIds.slice(1))
            refreshDelivered = true
          }
        }
        if (!refreshDelivered && refreshIds.length) {
          ackUnchanged(refreshIds)
          refreshDelivered = true
        }
        // No FIFO of old screenshots. On the next available slot encode
        // only the current canvas, including a last change that has settled.
        if (firstFrame) {
          firstFrame = false
          this.options.frameState?.(stream, 'ready')
        }
        if (!jpegReady || !pendingChange) return
        clearTimeout(nextSlot)
        nextSlot = undefined
        pendingChange = false
        const data = encodeFrame(canvas, profile)
        const sheet = previous && history?.capture(previous, canvas.width, canvas.height, now)
        const changes = sheet && encodeFrame(sheet, profile)
        framesClock.sent(sampling)
        const reply = await window.workbench.liveVoiceMedia({ type: 'frame', callId: this.options.callId, data,
          ...(changes && { changes }) })
        if (stream !== this.camera) return
        // The transport clock can lag our capture clock. Keep the change
        // pending even if this was the last different frame before idle.
        if (reply.frameRetryMs !== undefined) {
          pendingChange = true
          framesClock.retryAfter(reply.frameRetryMs)
        } else if (firstSend) {
          firstSend = false
          this.options.frameState?.(stream, 'sending')
        }
        if (reply.model && reply.model !== this.options.model) this.options.badge(reply.model)
      } catch {
        if (!refreshDelivered && refreshIds.length) ackUnchanged(refreshIds)
        if (stream === this.camera) await this.select(null).catch(() => this.options.failed())
      }
      finally {
        sending = false
        if (pendingRefreshes.length && stream === this.camera) {
          void tick()
        } else if (pendingChange && nextSlot === undefined && stream === this.camera) {
          // A poll just before a slot would cost another sampling interval.
          // Wake once at the transport deadline and sample the current frame.
          nextSlot = setTimeout(() => {
            nextSlot = undefined
            void tick()
          }, framesClock.waitMs())
        }
      }
    }
    this.frameRefresh = requestId => { void tick(requestId) }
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
    const timer = setInterval(() => void tick(), pollMs)
    this.polling = () => {
      history?.clear()
      this.guideUpdate = undefined
      this.frameRefresh = undefined
      if (pendingRefreshes.length) ackUnchanged(pendingRefreshes.splice(0))
      revision++
      painted?.track.stop()
      clearInterval(timer)
      clearTimeout(nextSlot)
      if (callback !== undefined) source.cancelVideoFrameCallback(callback)
      source.srcObject = null
    }
    void source.play().then(() => tick()).catch(() => { if (stream === this.camera) void this.select(null) })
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
    const { callId, model } = this.options
    const version = ++this.version
    const wasSharing = !!this.camera
    this.clearSource()
    if (!source || this.closed) {
      void window.workbench.liveVideoSources({ callId, source: null }).catch(() => {})
      if (!this.closed && wasSharing && this.capabilities.notifiesAudioOnlyOnVideoStop) {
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
      // Do not attach the previous source's JPEG while the new picker is open.
      // MAP also discards its partial unit when sharing ends.
      if (wasSharing && (this.options.localVideoCandidateFps || this.options.localVideoChanges)) {
        await window.workbench.liveVoiceMedia({ callId, type: 'audio-only' })
        if (this.closed || version !== this.version) return
      }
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
      if (!track || track.readyState === 'ended' || stream.active === false) throw new Error('live_track_unavailable')
      if (source.kind !== 'camera' || !this.profile.nativeCamera) this.sharedTrack = track
      track.onended = () => { if (stream === this.camera) void this.select(null) }
      // A tab may supply audio in the same display grant. Keep it muted and
      // disconnected until the user turns on audio for this specific source.
      for (const audio of stream.getAudioTracks?.() ?? []) audio.enabled = false
      this.options.changed({ videoSource: source, videoStream: stream, shareAudioEnabled: false })
      if (this.options.duplexRtc) {
        if (!this.ready || !this.video) throw new Error('live_session_not_started')
        await window.workbench.liveVoiceMedia({ callId, type: 'rtc-video' })
        if (this.closed || version !== this.version || this.camera !== stream) return
      }
      if (this.capabilities.usesRtcVideo) {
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

  close(options?: { settleUsage?: boolean }) {
    if (this.closed) return
    this.closed = true
    const settle = options?.settleUsage && !this.options.duplexRtc && this.ready
      && !this.finishing && !this.finalized && this.events?.readyState === 'open'
    if (settle) {
      // The controller owns the mic. Detach it before clearing a mix can rebind it.
      if (this.mic) this.mic.enabled = false
      void this.audio?.replaceTrack(null).catch(() => {})
      this.audio = undefined
      this.stopUplinkMonitor?.()
      this.stopUplinkMonitor = undefined
      if (this.remote) this.options.playback(null)
      release(this.remote)
      this.remote = undefined
    }
    this.stopSharingForHangup()
    if (settle) {
      const timer = setTimeout(() => this.finishSession(false), LIVE_HANGUP_SETTLE_MS)
      void this.finishPlayback().finally(() => {
        clearTimeout(timer)
        this.closePeer()
      })
    } else this.closePeer()
    void window.workbench?.liveVideoSources?.({ callId: this.options.callId, source: null }).catch(() => {})
  }
}
