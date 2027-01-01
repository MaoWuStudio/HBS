// SPDX-License-Identifier: MPL-2.0
import { LiveFrameScheduler } from '@shared/live/liveFrameScheduler'
import type { LiveVideoProfile } from '@shared/providers/capabilities/liveVideo'
import { liveVideoProfile } from '@shared/providers/capabilities/realtimeVoice'
import { resolveLiveTransportCapabilities, type LiveTransportCapabilities } from '@shared/contracts/modalityRouting'
import { LIVE_HANGUP_SETTLE_MS, LIVE_RTC_SAMPLE_MS, type LiveGuidePatch, type LiveVideoSource } from '@shared/contracts/voiceRouting'
import { LiveVideoAudioInput } from './liveVideoAudioInput'
import { startRtcUplinkMonitor } from './liveAudioUplink'
import { startLiveSourceFrames } from './liveSourceFrames'
import { LiveScreenSender } from './liveScreenSender'
import { recordSharedVideo, type LocalVideoRecording } from './liveVideoRecording'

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
  private readonly input: LiveVideoAudioInput
  private camera?: MediaStream
  private switchingSource = false
  private remote?: MediaStream
  private stopUplinkMonitor?: () => void
  private micPeak = 0
  private lastMicSignal?: number
  private lastMicSample?: number
  private zeroSince?: number
  // Keep the call clock across switches between desktop, tab and camera.
  private readonly framesClock = new LiveFrameScheduler()
  private readonly profile: LiveVideoProfile
  private sourceFrames?: ReturnType<typeof startLiveSourceFrames>
  private version = 0
  private closed = false
  private ready = false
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
    this.input = new LiveVideoAudioInput(this.capabilities, options)
  }
  private get audio() { return this.input.sender }
  private get mic() { return this.input.microphoneTrack }
  get usesRtc() { return this.direct || this.ready }
  get sendsAudioViaRtc() { return this.input.sendsAudioViaRtc }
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
      getMix: () => this.input.uplinkMix,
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
        const version = this.version
        void this.screenSender?.sample(this.options.callId).then(sent => {
          if (sent && camera && camera === this.camera && version === this.version) this.options.frameState?.(camera, 'sending')
        })
      },
      onInputIssue: this.options.inputIssue,
      onRecover: () => this.input.disableAudio(),
    })
  }

  async microphone(stream?: MediaStream, outputLabel?: string) {
    if (this.closed) return
    this.micPeak = 0
    this.lastMicSample = this.lastMicSignal = this.zeroSince = undefined
    this.micSinceInput = undefined
    const pending = this.input.setMicrophone(stream, outputLabel)
    if (this.direct && !this.peer) await this.connect()
    else await pending
  }

  setShareAudio(enabled: boolean) { return this.input.setShareAudio(enabled) }
  watchAudio(pcm: string | null, sampleRate?: number) { return this.input.watchAudio(pcm, sampleRate) }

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
      // Both hangup paths can outlive a missing receipt on a still-open channel.
      const timer = setTimeout(() => this.finishSession(false), LIVE_HANGUP_SETTLE_MS)
      this.finishing = () => {
        clearTimeout(timer)
        resolve()
      }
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
      this.input.attachSender(peer.addTransceiver('audio', { direction: 'sendrecv' }).sender)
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
              await this.input.activateRtc('duplex')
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
            && (this.audio?.track === this.mic || (delegation && this.input.active))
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
                && this.lastMicSignal !== undefined && this.mic?.enabled && !this.mic.muted && this.input.active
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
            await this.input.activateRtc('pcm')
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
      if (duplexRtc) await this.input.bindRtcAudio()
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
    this.video = undefined
    this.screenSender?.unbind()
    this.screenSender = undefined
    this.micSinceInput = undefined
    this.ready = false
    this.input.detachSender()
    if (this.remote) this.options.playback(null)
    release(this.remote)
    this.remote = undefined
    peer?.close()
  }

  applyGuides(patch: LiveGuidePatch) { this.sourceFrames?.applyGuides(patch) }

  refreshFrame(requestId: string) {
    if (this.sourceFrames) this.sourceFrames.refresh(requestId)
    else window.workbench?.pushLiveVideoFrameTap?.({ callId: this.options.callId, refreshId: requestId, unchanged: true })
  }

  private clearSource() {
    this.sharedTrack = undefined
    this.screenSender?.unbind()
    this.finishRecording?.()
    this.finishRecording = undefined
    if (this.camera) window.workbench?.pushLiveVideoFrameTap?.({ callId: this.options.callId, frame: null })
    this.input.clearSource()
    const frames = this.sourceFrames
    this.sourceFrames = undefined
    frames?.dispose()
    const video = this.camera?.getVideoTracks()[0]
    if (video) video.onended = null
    release(this.camera)
    this.camera = undefined
    this.options.changed({ videoSource: null, videoStream: null, shareAudioEnabled: false })
  }

  async select(source: LiveVideoSource | null, voiceToken?: string, requested?: () => boolean) {
    if (this.finishing || this.finalized || requested?.() === false) return
    const { callId, model } = this.options
    const version = ++this.version
    const obsolete = () => this.closed || version !== this.version || requested?.() === false
    const wasSharing = !!this.camera
    this.clearSource()
    if (!source || this.closed) {
      // A failed or cancelled picker has already detached the previous track.
      const stopVideo = wasSharing || this.switchingSource
      this.switchingSource = false
      void window.workbench.liveVideoSources({ callId, source: null }).catch(() => {})
      if (!this.closed && stopVideo && this.capabilities.notifiesAudioOnlyOnVideoStop) {
        const reply = await window.workbench.liveVoiceMedia({ callId, type: 'audio-only' })
        if (this.version !== version) return
        this.options.badge(reply.model ?? model)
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
      // Clear pending JPEGs before the next picker, including handshake and PCM queues.
      if (wasSharing && !this.capabilities.usesRtcVideo) {
        this.switchingSource = true
        await window.workbench.liveVoiceMedia({ callId, type: 'audio-only', switchingSource: true })
        if (obsolete()) return
      }
      if (!this.direct && this.peer && !this.ready) {
        await this.returnToAudio()
        if (obsolete()) return
      }
      await window.workbench.liveVideoSources({ callId, source, ...(voiceToken ? { voiceToken } : {}) })
      if (obsolete()) return
      const stream = source.kind === 'camera'
        ? await navigator.mediaDevices.getUserMedia({
            video: source.id === 'default' ? true : { deviceId: { exact: source.id } },
            audio: false,
          })
        : source.kind === 'browser'
          ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).catch(async error => {
              if (voiceToken || obsolete()) throw error
              return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
            })
          : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).catch(async error => {
              if (!voiceToken || obsolete() || navigator.userActivation?.isActive
                || !(error instanceof Error) || !['InvalidStateError', 'NotAllowedError'].includes(error.name)) throw error
              await window.workbench.liveVideoSources({ callId, source, voiceToken, desktopFallback: true })
              if (obsolete()) throw error
              const video: MediaTrackConstraints & { mandatory: { chromeMediaSource: string; chromeMediaSourceId: string } } = {
                mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.id },
              }
              return navigator.mediaDevices.getUserMedia({ audio: false, video })
            })
      if (obsolete()) { release(stream); return }
      this.switchingSource = false
      this.camera = stream
      const track = stream.getVideoTracks()[0]
      if (!track || track.readyState === 'ended' || stream.active === false) throw new Error('live_track_unavailable')
      if (source.kind !== 'camera' || !this.profile.nativeCamera) this.sharedTrack = track
      const current = () => !this.closed && version === this.version && stream === this.camera
      const stop = () => {
        if (!current()) return
        const stopping = this.select(null)
        const stopVersion = this.version
        void stopping.catch(() => { if (!this.closed && stopVersion === this.version) this.options.failed() })
      }
      track.onended = stop
      this.input.attachSource(stream, source.kind === 'browser', current)
      this.options.changed({ videoSource: source, videoStream: stream, shareAudioEnabled: false })
      if (!current()) return
      if (this.options.duplexRtc) {
        if (!this.ready || !this.video) throw new Error('live_session_not_started')
        await window.workbench.liveVoiceMedia({ callId, type: 'rtc-video' })
        if (!current()) return
      }
      if (this.capabilities.usesRtcVideo) {
        if (!this.peer) await this.connect()
        else if (current()) {
          await this.video?.replaceTrack(track)
          if (current()) this.screenSender?.bind(this.sharedTrack)
        }
      }
      if (current()) {
        this.sourceFrames = startLiveSourceFrames(stream, source, {
          callId, model, current, stop, profile: this.profile, framesClock: this.framesClock,
          localVideoChanges: this.options.localVideoChanges, localVideoCandidateFps: this.options.localVideoCandidateFps,
          maxVideoFps: this.options.videoLimits?.maxVideoFps, video: this.video,
          sharedTrack: this.sharedTrack, screenSender: this.screenSender,
          frameState: this.options.frameState, badge: this.options.badge, failed: this.options.failed,
        })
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
    this.input.close(!!settle)
    if (settle) {
      this.stopUplinkMonitor?.()
      this.stopUplinkMonitor = undefined
      if (this.remote) this.options.playback(null)
      release(this.remote)
      this.remote = undefined
    }
    this.stopSharingForHangup()
    if (settle) void this.finishPlayback().finally(() => this.closePeer())
    else this.closePeer()
    void window.workbench?.liveVideoSources?.({ callId: this.options.callId, source: null }).catch(() => {})
  }
}
