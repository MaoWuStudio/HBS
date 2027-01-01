// SPDX-License-Identifier: MPL-2.0
import type { LiveTransportCapabilities } from '@shared/contracts/modalityRouting'
import type { LiveMicrophoneNoiseReduction } from '@shared/contracts/voiceRouting'
import { classifyLiveAudioCaptureProfile } from './audioDeviceProfile'
import { decodeBase64Pcm16ToFloat32, PcmBufferQueue } from './liveAudioBridge'
import type { RtcUplinkMixState } from './liveAudioUplink'

interface Mix extends RtcUplinkMixState {
  gain: GainNode
  keepAlive?: GainNode
  tab?: MediaStreamAudioSourceNode
  mic?: MediaStreamAudioSourceNode
  hasPcm: boolean
  queue: PcmBufferQueue
}

/** One audio route per call. The capture owner stops the mic and tab tracks.
 * Only the mix destination and its Web Audio nodes belong to this route. */
export class LiveVideoAudioInput {
  private audio?: RTCRtpSender
  private binding?: { sender: RTCRtpSender; pending: Promise<void> }
  private mic?: MediaStreamTrack
  private noiseReduction: LiveMicrophoneNoiseReduction = null
  private source?: { track?: MediaStreamTrack; enabled: boolean }
  private mix?: Mix
  private rtcAudioActive = false
  private closed = false

  constructor(
    private readonly capabilities: Pick<LiveTransportCapabilities, 'directRtc' | 'supportsServerNoiseReduction' | 'usesRtcVideo'>,
    private readonly options: { callId: string; mixShare?: (stream?: MediaStream) => void },
  ) {}

  get sender() { return this.audio }
  get microphoneTrack() { return this.mic }
  get uplinkMix(): RtcUplinkMixState | undefined { return this.mix }
  get active() { return this.rtcAudioActive }
  get sendsAudioViaRtc() { return this.capabilities.directRtc || this.rtcAudioActive }

  attachSender(sender: RTCRtpSender) {
    this.audio = sender
  }

  activateRtc(previous: 'pcm' | 'duplex') {
    this.rtcAudioActive = true
    if (previous === 'pcm' && this.mix) this.options.mixShare?.()
    return this.bindRtcAudio()
  }

  detachSender() {
    this.binding = undefined
    this.audio = undefined
    this.rtcAudioActive = false
    if (!this.capabilities.directRtc && this.mix && !this.closed && this.source) {
      this.mix.mic?.disconnect()
      delete this.mix.mic
      this.options.mixShare?.(this.mix.output.stream)
    }
  }

  setMicrophone(stream?: MediaStream, outputLabel?: string) {
    if (this.closed) return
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
    if (this.rtcAudioActive) return this.bindRtcAudio()
    if (!this.capabilities.directRtc && this.mix?.context.state === 'running') this.options.mixShare?.(this.mix.output.stream)
  }

  attachSource(stream: MediaStream, browser: boolean, current: () => boolean) {
    // A tab capture must remain silent until this share is explicitly enabled.
    const tracks = stream.getAudioTracks?.() ?? []
    for (const audio of tracks) audio.enabled = false
    const track = tracks[0]
    const source = this.source = { track, enabled: false }
    if (browser && track) track.onended = () => {
      if (this.source === source && current()) this.disableAudio()
    }
  }

  clearSource() {
    const track = this.source?.track
    this.source = undefined
    if (track) {
      track.onended = null
      track.enabled = false
    }
    void this.dropMix().catch(() => {})
  }

  close(settle: boolean) {
    if (this.closed) return
    this.closed = true
    const sender = this.audio
    const pending = this.binding?.pending
    this.detachSender()
    if (settle) {
      if (this.mic) this.mic.enabled = false
      // Retire a delayed replaceTrack before detaching the last audio input.
      const detach = () => { void sender?.replaceTrack(null).catch(() => {}) }
      if (pending) void pending.then(detach, detach)
      else detach()
    }
    this.mic = undefined
    this.clearSource()
  }

  // A MediaStreamDestination can still report a live track while its context has
  // stopped producing samples. Keep the original (possibly muted) mic in that case.
  private rtcAudioTrack(): MediaStreamTrack | null {
    const mix = this.mix
    if (mix && this.source?.enabled && (mix.tab || mix.hasPcm) && mix.context.state === 'running') {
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

  async bindRtcAudio() {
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

  private syncMix(mix: Mix) {
    if (this.closed || !this.rtcAudioActive || this.mix !== mix) return
    const sender = this.audio, mic = this.mic
    return this.bindRtcAudio().catch(() => {
      if (this.mix === mix && this.audio === sender && this.mic === mic && this.rtcAudioActive) this.disableAudio()
    })
  }

  private async ensureMix(): Promise<Mix | undefined> {
    if (this.mix) return this.mix
    const context = new AudioContext()
    let output: MediaStreamAudioDestinationNode | undefined
    let installed = false
    try {
      output = context.createMediaStreamDestination()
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
      else {
        output?.stream.getAudioTracks().forEach(track => track.stop?.())
        void context.close().catch(() => {})
      }
      throw error
    }
  }

  async setShareAudio(enabled: boolean) {
    const source = this.source
    if (!source || this.closed) return
    source.enabled = enabled
    const tab = source.track
    if (tab) tab.enabled = enabled
    if (!enabled) return this.dropMix()
    let mix: Mix | undefined
    try {
      mix = await this.ensureMix()
      if (!tab || !mix || this.mix !== mix || mix.tab || this.source !== source || !source.enabled) return
      mix.tab = mix.context.createMediaStreamSource(new MediaStream([tab]))
      mix.tab.connect(mix.gain)
      if (this.rtcAudioActive) await this.bindRtcAudio()
    } catch (error) {
      // A failed request is reflected back to the host. Do not disable a later share.
      if (this.source !== source || !source.enabled || this.mix !== mix) return
      source.enabled = false
      if (tab) tab.enabled = false
      await this.dropMix().catch(() => {})
      if (this.source === source && !source.enabled) throw error
    }
  }

  disableAudio() {
    if (!this.source || this.closed) return
    void this.setShareAudio(false).catch(() => {})
    void window.workbench.controlLiveIsland?.({ type: 'set-share-audio', callId: this.options.callId, enabled: false })?.catch(() => {})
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
      // Schedule the mic replacement, but release the retired graph immediately.
      if (this.rtcAudioActive) return this.bindRtcAudio()
    } finally {
      for (const node of [previous.mic, previous.tab, previous.gain, previous.keepAlive]) {
        try { node?.disconnect?.() } catch { /* The context may already have closed. */ }
      }
      try { track?.stop?.() } finally { void previous.context.close().catch(() => {}) }
    }
  }

  async watchAudio(pcm: string | null, sampleRate = 16000) {
    // A retired process capture can finish after the next picker gesture. Its
    // marker only flushes queued PCM, never the new microphone or tab graph.
    if (pcm === null && this.mix) {
      this.mix.queue.clear()
      return
    }
    if (!pcm || !this.source?.enabled || this.closed) return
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
}
