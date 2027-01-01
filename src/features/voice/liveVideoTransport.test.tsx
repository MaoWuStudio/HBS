// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIVE_HANGUP_SETTLE_MS, type LiveMediaResponse } from '@shared/contracts/voiceRouting'
import { encodeLiveJpeg } from '@shared/live/liveFrameScheduler'
import { liveVideoProfile } from '@shared/providers/capabilities/realtimeVoice'
import { LiveAudioUplink } from './liveAudioUplink'
import { LiveScreenSender } from './liveScreenSender'
import { LiveVideoSession } from './liveVideoSession'
import { LiveFrameChanges } from './liveFrameChanges'

describe('Live screen sharing, media transport and diagnostics', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('accepts the peer-created Gemini events channel without duplicating the uplink or completion', async () => {
    const local = { label: 'events', readyState: 'open', send: vi.fn(), close: vi.fn() }
    const remote = { ...local, send: vi.fn(), onmessage: vi.fn(), onclose: vi.fn() }
    const audio = { track: null as unknown, replaceTrack: vi.fn(async (track: unknown) => { audio.track = track }) }
    const video = { replaceTrack: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }), setParameters: vi.fn() }
    const create = vi.fn(() => local)
    vi.stubGlobal('RTCPeerConnection', class {
      ondatachannel = vi.fn()
      addTransceiver = (kind: string) => ({ sender: kind === 'audio' ? audio : video })
      createDataChannel = create
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => { this.ondatachannel({ channel: remote }) }
      close = vi.fn()
    })
    const media = vi.fn(async (req: { type: string }) => req.type === 'offer' ? { sdp: 'answer' } : {})
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    const screen = { stop: vi.fn(), getSettings: () => ({ width: 1280, height: 720 }) }
    const camera = { stop: vi.fn(), getSettings: () => ({ width: 1920, height: 1080 }) }
    const old = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getDisplayMedia: async () => ({ getTracks: () => [screen], getVideoTracks: () => [screen] }),
      getUserMedia: async () => ({ getTracks: () => [camera], getVideoTracks: () => [camera] }),
    } })
    const failed = vi.fn()
    const call = new LiveVideoSession({ callId: 'r', provider: 'google', model: 'gemini-live-duplex-1', duplexRtc: true,
      changed: vi.fn(), playback: vi.fn(), failed, badge: vi.fn() })
    try {
      expect(call.sendsAudioViaRtc).toBe(true)
      await call.microphone({ getAudioTracks: () => [{}] } as MediaStream)
      expect(create).toHaveBeenCalledWith('events')
      expect(audio.replaceTrack).toHaveBeenCalledTimes(1)
      expect(media.mock.calls.filter(([req]) => req.type === 'rtc-open')).toHaveLength(1)
      const event = { event_type: 'output.transcript.start', transcript_id: 'x', source: 'user' }
      remote.onmessage({ data: JSON.stringify(event) })
      await Promise.resolve()
      expect(media).toHaveBeenCalledWith({ callId: 'r', type: 'rtc', event })
      await call.select({ kind: 'window', id: 'w', name: 'window' })
      expect(media).toHaveBeenCalledWith({ callId: 'r', type: 'rtc-video' })
      expect(video.replaceTrack).toHaveBeenCalledWith(screen)
      expect(video.setParameters).toHaveBeenCalledWith(expect.objectContaining({ encodings: [expect.objectContaining({ maxFramerate: 1 })] }))
      await call.select({ kind: 'camera', id: 'default', name: 'camera' })
      expect(video.replaceTrack).toHaveBeenCalledWith(camera)
      expect(video.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
        encodings: [expect.objectContaining({ maxFramerate: 1, scaleResolutionDownBy: 1920 / 1056 })],
      }))
      await call.select(null)
      expect(video.replaceTrack).toHaveBeenLastCalledWith(null)
      call.command({ event_type: 'function_result' })
      expect(remote.send).toHaveBeenCalledWith('{"event_type":"function_result"}')
      remote.onclose()
      call.close()
      expect(local.send).toHaveBeenCalledExactlyOnceWith('{"event_type":"interaction.complete"}')
      expect(failed).not.toHaveBeenCalled()
    } finally {
      call.close()
      if (old) Object.defineProperty(navigator, 'mediaDevices', old)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  })

  it('mixes only the selected tab track into the PCM path and falls back to video after audio rejection', async () => {
    const gain = { gain: { value: 1 }, connect: vi.fn() }
    const connect = vi.fn()
    const close = vi.fn(async () => {})
    const stream = { getAudioTracks: () => [{}] }
    vi.stubGlobal('AudioContext', class {
      createGain = () => gain
      createMediaStreamDestination = () => ({ stream })
      createMediaStreamSource = () => ({ connect })
      close = close
    })
    vi.stubGlobal('MediaStream', class {})
    const audio = { enabled: true, stop: vi.fn() }
    const track = { stop: vi.fn() }
    const video = { getTracks: () => [track], getAudioTracks: () => [], getVideoTracks: () => [track] }
    const getDisplayMedia = vi.fn().mockResolvedValueOnce({ ...video, getTracks: () => [track, audio], getAudioTracks: () => [audio] })
      .mockRejectedValueOnce(new Error('tab audio unavailable')).mockResolvedValue(video)
    const old = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia } })
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: vi.fn().mockResolvedValue({}) })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const mixShare = vi.fn(), changed = vi.fn()
    const call = new LiveVideoSession({ callId: 'g', provider: 'google', model: 'gemini-4-live', changed, mixShare,
      playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    const browser = { kind: 'browser' as const, id: 'b', name: '视频' }
    try {
      await call.select(browser)
      expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: true })
      expect(audio.enabled).toBe(false)
      expect(mixShare).not.toHaveBeenCalled()
      expect(connect).not.toHaveBeenCalled()
      expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ videoSource: browser, shareAudioEnabled: false }))
      await call.setShareAudio(true)
      expect(connect).toHaveBeenCalledWith(gain)
      expect(gain.gain.value).toBe(0.65)
      expect(mixShare).toHaveBeenCalledWith(stream)
      await call.setShareAudio(false)
      expect(audio.enabled).toBe(false)
      expect(gain.gain.value).toBe(0)
      expect(close).toHaveBeenCalledOnce()
      await call.setShareAudio(true)
      expect(audio.enabled).toBe(true)
      await call.select(browser)
      expect(getDisplayMedia).toHaveBeenLastCalledWith({ video: true, audio: false })
      expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ videoSource: browser, shareAudioEnabled: false }))
      expect(audio.stop).toHaveBeenCalledOnce()
    } finally {
      call.close()
      if (old) Object.defineProperty(navigator, 'mediaDevices', old)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it('reads the selected outbound codec and never combines audio counters across mics, streams or resets', () => {
    const meter = new LiveAudioUplink()
    const mic = { getSettings: () => ({ sampleRate: 16000, channelCount: 1, label: 'private-device' }) } as unknown as MediaStreamTrack
    const mix = { getSettings: () => ({ sampleRate: 48000, channelCount: 2 }) } as MediaStreamTrack
    const sample = (track: MediaStreamTrack, timestamp: number, bytesSent: number, ssrc = 7, codecId = 'out') => {
      const report = new Map<string, unknown>([
        ['in', { type: 'codec', mimeType: 'audio/PCMU', channels: 1, clockRate: 8000 }],
        ['out', { type: 'codec', mimeType: 'audio/opus', channels: 2, clockRate: 48000, sdpFmtpLine: 'private-device;stereo=0' }],
        ['other', { type: 'codec', mimeType: 'private-device' }],
        ['stream', { type: 'outbound-rtp', kind: 'audio', bytesSent, timestamp, ssrc, codecId }],
      ])
      return meter.sample(track, report as unknown as RTCStatsReport)
    }
    const first = { codec: 'opus', codecChannels: 2, rtpClockHz: 48000, opusStereo: false, trackSampleRate: 16000, trackChannels: 1 }
    expect(sample(mic, 1000, 2100)).toEqual(first)
    expect(sample(mic, 6000, 22100)).toEqual({ ...first, payloadKbps: 32 })
    expect(sample(mix, 11000, 42100)).toEqual({ ...first, trackChannels: 2, trackSampleRate: 48000 })
    expect(sample(mix, 16000, 1000)).not.toHaveProperty('payloadKbps')
    expect(sample(mix, 21000, 4000, 42)).not.toHaveProperty('payloadKbps')
    expect(sample(mix, 26000, 5000, 42, 'other')).toEqual({ codec: 'other', trackSampleRate: 48000, trackChannels: 2 })
    expect(sample(mix, 31000, 5000, 42, 'other')).toMatchObject({ payloadKbps: 0 })
    expect(meter.sample(null, new Map())).toEqual({})
  })

  it('raises the sender cap from the source preview immediately, holds it across wheel pauses, and settles back to idle', async () => {
    let count = 0
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(160 * 90 * 4).fill(255, 0, count * 4) }))
    const probe = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      canvas: { width: 160, height: 90 }, drawImage: vi.fn(), getImageData,
    } as unknown as CanvasRenderingContext2D)
    const caps: (number | undefined)[] = []
    const sender = new LiveScreenSender({
      getParameters: () => ({ encodings: [{}] }),
      setParameters: async (parameters: RTCRtpSendParameters) => { caps.push(parameters.encodings[0]!.maxFramerate) },
    } as unknown as RTCRtpSender)
    const source = { videoWidth: 3840, videoHeight: 2160 } as HTMLVideoElement
    const sample = async (at: number, changed: number, expected: number) => {
      count = changed
      sender.observeFrame(source, at)
      await vi.waitFor(() => expect(caps.at(-1)).toBe(expected))
    }
    try {
      sender.bind({ getSettings: () => ({ width: 3840, height: 2160 }) } as MediaStreamTrack)
      await sample(0, 0, 8)
      await sample(1500, 0, 1)
      await sample(1520, 12000, 1)
      expect(getImageData).toHaveBeenCalledTimes(2)
      await sample(1625, 3, 3)
      await sample(1750, 260, 5)
      await sample(1875, 14400, 8)
      await sample(2875, 14400, 8)
      await sample(3500, 14400, 1)
      expect(caps).toEqual([8, 1, 3, 5, 8, 1])
      sender.unbind()
      sender.observeFrame(source, 4000)
      expect(getImageData).toHaveBeenCalledTimes(7)
    } finally { probe.mockRestore() }
  })

  it('never carries a desktop scale onto a camera and discards samples after switching sources', async () => {
    let scale = 1
    let cap: number | undefined
    const metrics = vi.fn()
    const sender = {
      getParameters: () => ({ encodings: [{ scaleResolutionDownBy: scale, maxFramerate: cap }] }),
      setParameters: vi.fn(async (params: RTCRtpSendParameters) => {
        scale = params.encodings[0]!.scaleResolutionDownBy!
        cap = params.encodings[0]!.maxFramerate
      }),
      getStats: async () => [{ type: 'outbound-rtp', kind: 'video', frameWidth: 1056, frameHeight: 594 }],
    }
    vi.stubGlobal('workbench', { liveVoiceMedia: metrics })
    try {
      const screen = new LiveScreenSender(sender as unknown as RTCRtpSender)
      screen.bind({ getSettings: () => ({ width: 2160, height: 3840 }) } as MediaStreamTrack)
      await vi.waitFor(() => expect(scale).toBeCloseTo(3840 / 1056))
      expect(cap).toBe(8)
      screen.resize(800, 450)
      screen.resize(1920, 1080)
      await vi.waitFor(() => expect(scale).toBeCloseTo(1920 / 1056))
      const stale = screen.sample('screen')
      screen.unbind()
      screen.bind()
      await stale
      await vi.waitFor(() => expect(scale).toBe(1))
      expect(cap).toBeUndefined()
      expect(metrics).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it.each(['screen', 'window'] as const)('keeps %s mic-only until enabled and recovers a stalled mix without dropping video', async kind => {
    const mixedTrack = { id: 'mixed-track', stop: vi.fn() }
    const micTrack = { id: 'mic-track', enabled: true, label: 'Headset Microphone', stop: vi.fn() }
    const gain = { gain: { value: 1 }, connect: vi.fn() }
    const keepAlive = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }
    const destination = {}
    const sourceConnect = vi.fn()
    const sourceDisconnect = vi.fn()
    const closeCtx = vi.fn(async () => {})
    const outputStream = { getAudioTracks: () => [mixedTrack] }
    const createdSources: unknown[] = []
    const constructed = vi.fn()
    let context!: { state: string; currentTime: number; onstatechange: (() => void) | null }
    const resume = vi.fn(async () => { context.state = 'running' })
    const createBuffer = vi.fn(() => ({ duration: 0.02, getChannelData: () => new Float32Array(320) }))
    vi.stubGlobal('AudioContext', class {
      constructor(...args: unknown[]) { constructed(...args); context = this }
      onstatechange = null
      state = 'suspended'
      resume = resume
      currentTime = 0
      destination = destination
      gains = [gain, keepAlive]
      createGain = () => this.gains.shift()
      createMediaStreamDestination = () => ({ stream: outputStream })
      createMediaStreamSource = (s: unknown) => {
        createdSources.push(s)
        return { mediaStream: s, connect: sourceConnect, disconnect: sourceDisconnect }
      }
      createBuffer = createBuffer
      createBufferSource = () => ({ buffer: null, onended: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn() })
      close = closeCtx
    })
    vi.stubGlobal('MediaStream', class {
      constructor(public tracks: unknown[] = []) {}
      getTracks = () => this.tracks
      getAudioTracks = () => this.tracks
    })
    let sampleNumber = 0
    const videoSender = { replaceTrack: vi.fn(async () => {}), getParameters: () => ({ encodings: [{ priority: 'medium' }] }),
      getStats: vi.fn(async () => {
        const n = ++sampleNumber
        return [
          { type: 'media-source', kind: 'video', framesPerSecond: 60, trackIdentifier: 'private-screen' },
          { type: 'outbound-rtp', kind: 'video', ssrc: 1, frameWidth: 1056, frameHeight: 594, framesPerSecond: 30,
            framesSent: n * 150, framesEncoded: n * 150, totalEncodeTime: n * 0.45, bytesSent: n * 250000,
            timestamp: n * 5000, qualityLimitationReason: 'bandwidth' },
        ]
      }), setParameters: vi.fn(async () => {}) }
    let packetsSent = 170
    let totalAudioEnergy = 0.125
    const getStats = vi.fn(async () => [
      { type: 'outbound-rtp', kind: 'audio', packetsSent, totalPacketSendDelay: packetsSent * 0.004, remoteId: 'private' },
      { type: 'remote-inbound-rtp', kind: 'audio', packetsLost: 3, roundTripTime: 0.135 },
      { type: 'media-source', kind: 'audio', totalAudioEnergy, trackIdentifier: 'private' },
    ])
    const audioSender = { track: null as unknown, getStats,
      replaceTrack: vi.fn(async (track: unknown) => { audioSender.track = track }) }
    const events = { readyState: 'open', onmessage: undefined as ((data: { data: string }) => void) | undefined, send: vi.fn(), close: vi.fn() }
    let emitStarted!: () => void
    vi.stubGlobal('RTCPeerConnection', class {
      addTransceiver = (kind: string) => ({ sender: kind === 'video' ? videoSender : audioSender })
      createDataChannel = () => events
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => {
        emitStarted = () => { events.onmessage?.({ data: '{"type":"session.started"}' }) }
      }
      close = vi.fn()
    })
    const screenTrack = { stop: vi.fn(), getSettings: () => ({ width: 3840, height: 2160 }) }
    const oldMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn(async () => ({
          getTracks: () => [screenTrack],
          getVideoTracks: () => [screenTrack],
          getAudioTracks: () => [],
        })),
      },
    })
    const media = vi.fn(async (req: { type: string }): Promise<LiveMediaResponse> => req.type === 'offer' ? { sdp: 'answer' } : { model: 'gpt-live-1.2' })
    const controlLiveIsland = vi.fn()
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media, controlLiveIsland })
    const mixShare = vi.fn()
    const changed = vi.fn()
    const inputIssue = vi.fn()
    const call = new LiveVideoSession({
      callId: 'rtc-mix', provider: 'openai', model: 'gpt-realtime-2.1',
      mixShare, changed, inputIssue, badge: vi.fn(), playback: vi.fn(), failed: vi.fn(),
    })
    try {
      await call.microphone({ getAudioTracks: () => [micTrack] } as unknown as MediaStream)
      const fallback = vi.fn(async () => ({ getTracks: () => [screenTrack], getVideoTracks: () => [screenTrack] }))
      if (kind === 'window') {
        vi.mocked(navigator.mediaDevices.getDisplayMedia).mockRejectedValueOnce(Object.assign(new Error('gesture'), { name: 'InvalidStateError' }))
        Object.assign(navigator.mediaDevices, { getUserMedia: fallback })
      }
      const pendingSelect = call.select({ kind, id: kind + ':0:0', name: '测试画面' }, kind === 'window' ? 'one-use' : undefined)
      await vi.waitFor(() => expect(emitStarted).toBeTypeOf('function'))
      expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ shareAudioEnabled: false }))
      expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false })
      if (kind === 'window') {
        expect(window.workbench.liveVideoSources).toHaveBeenCalledWith(expect.objectContaining({ desktopFallback: true, voiceToken: 'one-use' }))
        expect(fallback).toHaveBeenCalledWith({ audio: false, video: { mandatory: {
          chromeMediaSource: 'desktop', chromeMediaSourceId: 'window:0:0',
        } } })
      }
      // Most users enable sound after the video connects; allow an early toggle as well.
      const silence = btoa(String.fromCharCode(...new Uint8Array(640)))
      const pcm = btoa(String.fromCharCode(1, ...new Uint8Array(639)))
      vi.useFakeTimers()
      if (kind === 'screen') {
        emitStarted()
        await pendingSelect
        expect(audioSender.track).toBe(micTrack)
        call.noteMicLevel(0.75)
        await vi.advanceTimersByTimeAsync(300)
        call.noteMicLevel(0)
        events.onmessage?.({ data: JSON.stringify({ type: 'session.input_transcript.delta', start_ms: 10, end_ms: 200, delta: '喂' }) })
        expect(media).toHaveBeenCalledWith(expect.objectContaining({ type: 'rtc', micIdleMs: 300, elapsedMs: 300 }))
        call.noteMicLevel(0.7)
        await vi.advanceTimersByTimeAsync(9700)
        expect(media).toHaveBeenCalledWith(expect.objectContaining({
          type: 'rtc-audio-stats', micWithoutTranscriptMs: 9700, micSampleAgeMs: 9700, micIdleMs: 9700,
        }))
        events.onmessage?.({ data: JSON.stringify({ type: 'session.input_transcript.delta', delta: '你好' }) })
        await vi.advanceTimersByTimeAsync(5000)
        expect(media.mock.calls.filter(([packet]) => packet.type === 'rtc-audio-stats').at(-1)?.[0]).not.toHaveProperty('micWithoutTranscriptMs')
        const input = () => {
          events.onmessage?.({ data: JSON.stringify({ type: 'session.input_transcript.delta', delta: '喂' }) })
          return media.mock.calls.filter(([packet]) => packet.type === 'rtc').at(-1)?.[0]
        }
        expect(input()).not.toHaveProperty('micSilent')
        call.noteMicLevel(0)
        for (let n = 0; n < 5; n++) {
          await vi.advanceTimersByTimeAsync(1000)
          call.noteMicLevel(0)
        }
        expect(input()).toHaveProperty('micSilent', true)
        call.noteMicLevel(0.001)
        expect(input()).not.toHaveProperty('micSilent')
        micTrack.enabled = false
        expect(input()).toHaveProperty('micSilent', true)
        micTrack.enabled = true
        const sampleMic = async (level: number, stalled = false) => {
          if (!stalled) { packetsSent++; totalAudioEnergy += level }
          call.noteMicLevel(level)
          await vi.advanceTimersByTimeAsync(5_000)
        }
        await sampleMic(0.6)
        await sampleMic(0)
        await sampleMic(0)
        await sampleMic(0.03)
        expect(inputIssue).not.toHaveBeenCalledWith('weak')
        expect(inputIssue).not.toHaveBeenCalledWith('stalled')
        await sampleMic(0.02)
        expect(inputIssue).toHaveBeenLastCalledWith('weak')
        input()
        await sampleMic(0.02)
        expect(inputIssue).toHaveBeenLastCalledWith(null)
        await sampleMic(0.6, true)
        expect(inputIssue).not.toHaveBeenCalledWith('stalled')
        await sampleMic(0.6, true)
        expect(inputIssue).toHaveBeenLastCalledWith('stalled')
        await sampleMic(0.6)
        expect(inputIssue).toHaveBeenLastCalledWith(null)
        expect(audioSender.track).toBe(micTrack)
        expect(micTrack.stop).not.toHaveBeenCalled()
      }
      await call.watchAudio(pcm)
      expect(constructed).not.toHaveBeenCalled()
      expect(mixShare).not.toHaveBeenCalled()
      expect(createBuffer).not.toHaveBeenCalled()
      expect(audioSender.replaceTrack).not.toHaveBeenCalledWith(mixedTrack)
      await call.setShareAudio(true)
      expect(constructed.mock.calls).toEqual([[]])
      expect(resume).toHaveBeenCalledOnce()
      await call.watchAudio(silence)
      expect(createBuffer).not.toHaveBeenCalled()
      expect(gain.connect).toHaveBeenCalledWith(keepAlive)
      expect(keepAlive.gain.value).toBe(0)
      expect(keepAlive.connect).toHaveBeenCalledWith(destination)
      expect(gain.connect).not.toHaveBeenCalledWith(destination)
      if (kind === 'screen') expect(audioSender.track).toBe(micTrack)
      await call.watchAudio(pcm, 24000)
      expect(createBuffer).toHaveBeenCalledWith(1, 320, 24000)
      await call.watchAudio(null)
      expect(closeCtx).not.toHaveBeenCalled()
      await call.watchAudio(pcm)
      expect(createBuffer).toHaveBeenLastCalledWith(1, 320, 16000)
      if (kind === 'window') {
        expect(mixShare).toHaveBeenCalledWith(outputStream)
        emitStarted()
        await pendingSelect
        expect(mixShare).toHaveBeenLastCalledWith()
      }
      expect(audioSender.replaceTrack).toHaveBeenCalledWith(mixedTrack)
      expect(createdSources.some(s => (s as { tracks?: unknown[] })?.tracks?.[0] === micTrack)).toBe(true)
      // The shared track is not evidence of microphone speech. The separate
      // mic meter can still prevent an acknowledgement from talking over it.
      call.noteMicLevel(0.5)
      await vi.advanceTimersByTimeAsync(37)
      events.onmessage?.({ data: '{"type":"session.input_transcript.delta","delta":"测试"}' })
      expect(media.mock.lastCall?.[0]).not.toHaveProperty('micIdleMs')
      const mixedAck = { type: 'session.commentary.append', delegation_id: 'mixed', content: '已接收' }
      media.mockResolvedValueOnce({ model: 'gpt-live-1.2', command: mixedAck, optionalAcknowledgement: true })
      events.onmessage?.({ data: '{"type":"session.delegation.created"}' })
      expect(media.mock.lastCall?.[0]).toMatchObject({ type: 'rtc', micIdleMs: 37 })
      call.noteMicLevel(0.6)
      await vi.advanceTimersByTimeAsync(0)
      expect(events.send).toHaveBeenLastCalledWith(JSON.stringify({ ...mixedAck, type: 'session.thinking.append' }))
      expect(videoSender.setParameters).toHaveBeenCalledWith({ encodings: [{ priority: 'low', scaleResolutionDownBy: 3840 / 1056, maxFramerate: 8 }], degradationPreference: 'maintain-resolution' })
      expect(media).toHaveBeenCalledWith({
        callId: 'rtc-mix', type: 'rtc-audio-stats', source: kind === 'screen' ? 'mic' : 'mix',
        micEnabled: true, micPeak: 0, mixRunning: kind === 'screen' ? null : true, packetsSent: 170, packetsLost: 3, totalAudioEnergy: 0.125,
        roundTripMs: 135,
      })
      const sample = async (micLevel = 0, seconds = 5) => {
        context.currentTime += seconds
        call.noteMicLevel(micLevel)
        await vi.advanceTimersByTimeAsync(5_000)
      }
      packetsSent++
      totalAudioEnergy += 0.1
      await sample(0, 5)
      packetsSent++
      totalAudioEnergy += 0.1
      await sample(0, 5)
      expect(media).toHaveBeenCalledWith({ type: 'rtc-video-stats', callId: 'rtc-mix', stats: {
        captureWidth: 3840, captureHeight: 2160, captureFps: 60, targetFps: 8, encodedWidth: 1056, encodedHeight: 594,
        encodedFps: 30, framesSent: 300, senderSequence: expect.any(Number), cpuLimited: 0, bandwidthLimited: 1, kbps: 400, encodeMs: 3,
      } })
      // A static clock with increasing energy and ordinary silence with a moving clock are healthy.
      for (let i = 0; i < 3; i++) {
        totalAudioEnergy += 0.25
        packetsSent++
        await sample(0.5, 0)
        expect(media).toHaveBeenCalledWith(expect.objectContaining({ sendQueueMs: 4, roundTripMs: 135 }))
      }
      await sample()
      await sample()
      expect(audioSender.track).toBe(mixedTrack)
      micTrack.enabled = false
      await sample(0.5, 0)
      await sample(0.5, 0)
      expect(audioSender.track).toBe(mixedTrack)
      expect(controlLiveIsland).not.toHaveBeenCalled()
      context.state = 'suspended'
      context.onstatechange?.()
      expect(audioSender.track).toBe(micTrack)
      expect(micTrack.enabled).toBe(false)
      const secondMic = { ...micTrack, id: 'new' }
      await call.microphone({ getAudioTracks: () => [secondMic] } as unknown as MediaStream)
      expect(audioSender.track).toBe(secondMic)
      context.state = 'running'
      context.onstatechange?.()
      expect(audioSender.track).toBe(mixedTrack)
      expect(createdSources.at(-1)).toMatchObject({ tracks: [secondMic] })
      await call.setShareAudio(false)
      expect(keepAlive.disconnect).toHaveBeenCalledOnce()
      expect(audioSender.track).toBe(secondMic)
      expect(context.onstatechange).toBeNull()
      expect(secondMic.stop).not.toHaveBeenCalled()
      expect(mixShare.mock.calls.filter(([stream]) => stream === outputStream)).toHaveLength(kind === 'screen' ? 0 : 1)
      secondMic.enabled = true
      await sample(0.8, 0)
      await sample(0.8, 0)
      expect(controlLiveIsland).not.toHaveBeenCalled()
      const reopen = async () => {
        const oldContext = context
        await call.setShareAudio(true)
        await call.watchAudio(pcm)
        expect(context).not.toBe(oldContext)
        expect(audioSender.track).toBe(mixedTrack)
        await sample(0.5, 0)
      }
      await reopen()
      if (kind === 'screen') {
        await sample(0, 0)
      } else {
        // One stalled interval does not trip recovery, and normal growth clears the strike.
        await sample(0.5)
        packetsSent++
        totalAudioEnergy++
        await sample(0.5)
        packetsSent++
        await sample(0.12)
        expect(audioSender.track).toBe(mixedTrack)
        expect(controlLiveIsland).not.toHaveBeenCalled()
        // Silence and unavailable statistics break a consecutive run of bad samples.
        packetsSent++
        await sample(0)
        expect(audioSender.track).toBe(mixedTrack)
        expect(controlLiveIsland).not.toHaveBeenCalled()
        packetsSent++
        await sample(0.12)
        expect(audioSender.track).toBe(mixedTrack)
        getStats.mockRejectedValueOnce(new Error('stats unavailable'))
        await sample(0.5)
        await sample(0.5)
        await sample(0.5)
        expect(audioSender.track).toBe(mixedTrack)
        media.mockImplementationOnce(() => { throw new Error('diagnostics unavailable') })
        await sample(0.5)
      }
      expect(audioSender.track).toBe(secondMic)
      expect(controlLiveIsland).toHaveBeenCalledExactlyOnceWith({ type: 'set-share-audio', callId: 'rtc-mix', enabled: false })
      expect(media).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'rtc-audio-stats', source: 'mix', recoveredReason: kind === 'screen' ? 'clock_frozen' : 'zero_uplink_energy',
      }))
      expect(keepAlive.disconnect).toHaveBeenCalledTimes(2)
      await reopen()
      media.mockImplementationOnce(() => new Promise(() => {}))
      totalAudioEnergy++
      await sample(0.4)
      expect(audioSender.track).toBe(mixedTrack)
      totalAudioEnergy++
      await sample(0.4)
      expect(audioSender.track).toBe(secondMic)
      expect(media).toHaveBeenLastCalledWith(expect.objectContaining({ recoveredReason: 'zero_uplink_energy' }))
      await call.setShareAudio(true)
      let finish!: () => void
      audioSender.replaceTrack.mockImplementationOnce(track => new Promise<void>(resolve => {
        finish = () => { audioSender.track = track; resolve() }
      }))
      const attaching = call.watchAudio(pcm)
      await vi.advanceTimersByTimeAsync(0)
      const disabling = call.setShareAudio(false)
      const thirdMic = { ...secondMic, id: 'newest' }
      const switching = call.microphone({ getAudioTracks: () => [thirdMic] } as unknown as MediaStream)
      expect(audioSender.track).toBe(secondMic)
      finish()
      await Promise.all([attaching, disabling, switching])
      expect(audioSender.track).toBe(thirdMic)
      resume.mockRejectedValueOnce(new Error('resume failed'))
      await expect(call.setShareAudio(true)).rejects.toThrow('resume failed')
      expect(context.onstatechange).toBeNull()
      expect(audioSender.track).toBe(thirdMic)
      expect(call.sendsAudioViaRtc).toBe(true)
      expect(videoSender.replaceTrack).toHaveBeenCalledExactlyOnceWith(screenTrack)
      expect(screenTrack.stop).not.toHaveBeenCalled()
      expect(events.close).not.toHaveBeenCalled()
      expect(secondMic.stop).not.toHaveBeenCalled()
      const ack = { type: 'session.commentary.append', delegation_id: 'followup', content: '已接收' }
      media.mockResolvedValueOnce({ model: 'gpt-live-1.2', command: ack, optionalAcknowledgement: true })
      events.onmessage?.({ data: '{"type":"session.delegation.created"}' })
      call.noteMicLevel(0.65)
      await vi.advanceTimersByTimeAsync(0)
      expect(events.send).toHaveBeenLastCalledWith(JSON.stringify({ ...ack, type: 'session.thinking.append' }))
      // A failure or a question must still be delivered even when a caller resumes during IPC.
      const question = { ...ack, content: '请确认目标' }
      media.mockResolvedValueOnce({ model: 'gpt-live-1.2', command: question })
      events.onmessage?.({ data: '{"type":"session.delegation.created"}' })
      await vi.advanceTimersByTimeAsync(0)
      expect(events.send).toHaveBeenLastCalledWith(JSON.stringify(question))
      call.close({ settleUsage: true })
      expect(events.send).toHaveBeenCalledWith(JSON.stringify({ type: 'session.close' }))
      expect(events.close).not.toHaveBeenCalled()
      expect(screenTrack.stop).toHaveBeenCalledOnce()
      expect(audioSender.track).toBeNull()
      media.mockClear()
      events.onmessage?.({ data: '{"type":"session.delegation.created"}' })
      events.onmessage?.({ data: '{"type":"session.output_transcript.delta","delta":"late"}' })
      expect(media).not.toHaveBeenCalled()
      if (kind === 'screen') {
        const event = { type: 'session.closed', usage: { seconds: 24 } }
        events.onmessage?.({ data: JSON.stringify(event) })
        await vi.advanceTimersByTimeAsync(0)
        expect(media).toHaveBeenCalledWith({ callId: 'rtc-mix', type: 'rtc', event })
      } else {
        await vi.advanceTimersByTimeAsync(LIVE_HANGUP_SETTLE_MS)
        expect(media).not.toHaveBeenCalled()
      }
      expect(events.close).toHaveBeenCalledOnce()
    } finally {
      call.close()
      vi.useRealTimers()
      if (oldMedia) Object.defineProperty(navigator, 'mediaDevices', oldMedia)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it.each(['openai', 'google'])('adds and removes guides on a static %s screen without changing the source', async provider => {
    vi.useFakeTimers()
    const source = { stop: vi.fn() }
    const composite = { stop: vi.fn() }
    const sender = { replaceTrack: vi.fn().mockResolvedValue(undefined) }
    const media = vi.fn(async (m: { type: string }) => m.type === 'offer' ? { sdp: 'answer' } : {})
    const tap = vi.fn()
    const events = { readyState: 'open', onmessage: undefined as ((data: { data: string }) => void) | undefined, close: vi.fn() }
    vi.stubGlobal('RTCPeerConnection', class {
      addTransceiver = (kind: string) => ({ sender: kind === 'video' ? sender : { replaceTrack: vi.fn() } })
      createDataChannel = () => events
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => events.onmessage?.({ data: '{"type":"session.started"}' })
      close = vi.fn()
    })
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), pushLiveVideoFrameTap: tap, liveVoiceMedia: media })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getDisplayMedia: vi.fn(async () => ({ getVideoTracks: () => [source], getTracks: () => [source] })),
    } })
    let pending!: () => void
    class Bitmap { onload!: () => void; set src(_: string) { pending = this.onload } }
    vi.stubGlobal('Image', Bitmap)
    let pixel = 0
    const drawImage = vi.fn((image: unknown) => { pixel = image instanceof Bitmap ? 42 : 0 })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage, getImageData: () => ({ data: new Uint8ClampedArray([pixel,0,0,0]) }),
    } as unknown as CanvasRenderingContext2D)
    const previous = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'captureStream')
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true, value: () => ({ getVideoTracks: () => [composite] }) })
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => 'data:image/jpeg;base64,/9j/' + pixel)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(3840)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(2160)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const frameState = vi.fn()
    const call = new LiveVideoSession({ callId: 'guides', provider, model: provider === 'openai' ? 'gpt-realtime-2.1' : 'gemini-4-live', frameState,
      changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    try {
      if (provider === 'openai') await call.microphone({ getAudioTracks: () => [{ label: 'Mic' }] } as unknown as MediaStream)
      await call.select({ kind: 'screen', id: 'screen:1', name: 'Board' })
      await vi.advanceTimersByTimeAsync(1010)
      expect(frameState.mock.calls[0]?.[1]).toBe('ready')
      const key = tap.mock.calls[0]![0].guideKey
      const patch = { key, png: 'image', box: [0.25,0.25,0.5,0.5] as const }
      call.applyGuides(patch)
      pending()
      await vi.advanceTimersByTimeAsync(1010)
      expect(tap.mock.calls.at(-1)?.[0].frame.data).toBe('/9j/42')
      expect(drawImage).toHaveBeenCalledWith(expect.any(Bitmap), 480, 270, 960, 540)
      if (provider === 'openai') {
        expect(sender.replaceTrack).toHaveBeenLastCalledWith(composite)
        expect(drawImage).toHaveBeenCalledWith(expect.any(Bitmap), 264, 148.5, 528, 297)
      } else expect(media).toHaveBeenCalledWith(expect.objectContaining({ type: 'frame', data: '/9j/42' }))
      call.applyGuides(patch)
      call.applyGuides({ key })
      pending()
      await vi.advanceTimersByTimeAsync(1100)
      expect(tap.mock.calls.at(-1)?.[0].frame.data).toBe('/9j/0')
      if (provider === 'openai') {
        expect(sender.replaceTrack).toHaveBeenLastCalledWith(source)
        expect(composite.stop).toHaveBeenCalledOnce()
      }
      expect(source.stop).not.toHaveBeenCalled()
    } finally {
      call.close()
      if (previous) Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', previous)
      else Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream')
      vi.useRealTimers()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })

  it('keeps Seed compression soft and resizes oversized Omni frames from the original aspect ratio', () => {
    const large = 'x'.repeat(300 * 1024)
    const encode = vi.fn((_q: number, _width: number, height: number) => height > 800 ? large : 'small')
    expect(encodeLiveJpeg(liveVideoProfile('doubao_voice', 'doubao-seed-realtime-1.0'), 1080, 1920, encode)).toBe(large)
    expect(encode.mock.calls).toEqual([[0.75, 720, 1280], [0.65, 720, 1280]])
    encode.mockClear()
    expect(encodeLiveJpeg(liveVideoProfile('qwen', 'qwen3.8-omni-flash-realtime'), 1080, 1920, encode)).toBe('small')
    expect(encode.mock.calls).toEqual([
      [0.84, 576, 1024], [0.65, 576, 1024], [0.45, 576, 1024], [0.28, 576, 1024], [0.65, 432, 768],
    ])
  })

  it('retains transient pixels in chronological order and retires old layouts and sources', () => {
    const history = new LiveFrameChanges()
    const tiles: number[][] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(),
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (image: ImageData) => tiles.push([...new Uint32Array(image.data.buffer)]),
    } as unknown as CanvasRenderingContext2D)
    const a = new Uint32Array(32)
    a[0] = 1
    const b = new Uint32Array(32)
    b[31] = 2
    const empty = new Uint32Array(32)
    expect(history.capture(a, 8, 4, 0)).toBeUndefined()
    expect(history.capture(empty, 8, 4, 100)).toMatchObject({ width: 4, height: 2 })
    expect(tiles[0]?.[0]).toBe(1)
    expect(history.capture(b, 8, 4, 200)).toBeDefined()
    history.clear()
    history.capture(a, 8, 4, 300)
    const c = a.slice()
    c[1] = 3
    history.capture(c, 8, 4, 400)
    tiles.length = 0
    expect(history.capture(empty, 8, 4, 500)).toMatchObject({ width: 14, height: 2 })
    expect(tiles.map(tile => tile[1])).toEqual([0, 3])
    expect(history.capture(b, 4, 8, 600)).toBeUndefined()
    expect(history.capture(empty, 4, 8, 1600)).toBeUndefined()
    expect(history.capture(new Uint32Array(32).fill(8), 4, 8, 1700)).toBeUndefined()
    history.clear()
    expect(history.capture(a, 4, 8, 1800)).toBeUndefined()
  })

  it('sends an optional change image only on the negotiated local path and keeps it off the HD tap', async () => {
    vi.useFakeTimers()
    const media = vi.fn().mockResolvedValue({})
    const tap = vi.fn()
    vi.stubGlobal('workbench', { liveVoiceMedia: media, pushLiveVideoFrameTap: tap, liveVideoSources: async () => [] })
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getDisplayMedia: async () => {
        const track = { stop: vi.fn() }
        return { getVideoTracks: () => [track], getTracks: () => [track] }
      },
    } })
    let pixel = 1
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(), fillRect: vi.fn(), putImageData: vi.fn(),
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      getImageData: () => {
        const data = new Uint8ClampedArray(8 * 4 * 4)
        data[0] = pixel
        return { data }
      },
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      return 'data:image/jpeg;base64,' + (this.width === 4 ? '/9j/CA==' : '/9j/AA==')
    })
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(8)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(4)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const call = new LiveVideoSession({ callId: 'd', provider: 'local-8098', model: 'local', localVideoChanges: true,
      changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    const source = { kind: 'window' as const, id: 'a', name: 'A' }
    try {
      await call.select(source)
      await vi.advanceTimersByTimeAsync(0)
      const single = { type: 'frame', callId: 'd', data: '/9j/AA==' }
      expect(media).toHaveBeenLastCalledWith(single)
      pixel = 0
      await vi.advanceTimersByTimeAsync(100)
      expect(media).toHaveBeenLastCalledWith({ ...single, changes: '/9j/CA==' })
      expect(tap.mock.calls.at(-1)?.[0].frame.data).toBe(single.data)
      expect(tap.mock.calls.at(-1)?.[0]).not.toHaveProperty('changes')
      await call.select({ ...source, id: 'b' })
      await vi.advanceTimersByTimeAsync(100)
      expect(media).toHaveBeenLastCalledWith(single)
      await vi.advanceTimersByTimeAsync(2000)
      expect(media).toHaveBeenCalledTimes(4)
    } finally {
      call.close()
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  })

  it('refreshes the local pending JPEG on motion and clears it before acquiring another source', async () => {
    vi.useFakeTimers()
    const model = 'openbmb/MiniCPM-o-4_5'
    const media = vi.fn().mockResolvedValue({ model })
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const acquire = vi.fn(async () => {
      const track = { stop: vi.fn() }
      return { getTracks: () => [track], getVideoTracks: () => [track] }
    })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia: acquire } })
    let pixel = 0
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([pixel, 0, 0, 0]) }),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => 'data:image/jpeg;base64,/9j/' + pixel)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1280)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(720)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const call = new LiveVideoSession({ callId: 'm', provider: 'local-8098', model, localVideoCandidateFps: 5,
      changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    try {
      await call.select({ kind: 'window', id: 'a', name: 'A' })
      await vi.advanceTimersByTimeAsync(0)
      for (pixel = 32; pixel <= 128; pixel += 32) {
        await vi.advanceTimersByTimeAsync(199)
        expect(media).toHaveBeenCalledTimes(pixel / 32)
        await vi.advanceTimersByTimeAsync(1)
        expect(media).toHaveBeenLastCalledWith({ callId: 'm', type: 'frame', data: '/9j/' + pixel })
      }
      pixel = 128
      await vi.advanceTimersByTimeAsync(2400)
      expect(media).toHaveBeenCalledTimes(5)
      await call.select({ kind: 'window', id: 'b', name: 'B' })
      expect(media.mock.calls[5]?.[0]).toEqual({ callId: 'm', type: 'audio-only', switchingSource: true })
      expect(media.mock.invocationCallOrder[5]).toBeLessThan(acquire.mock.invocationCallOrder[1]!)
    } finally {
      call.close()
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  })

  it('discards the previous JPEG before a failed source change and returns to the voice model on failure', async () => {
    const media = vi.fn().mockResolvedValue({ model: 'gemini-3.8-live' })
    const badge = vi.fn()
    const track = { stop: vi.fn() }
    const acquire = vi.fn().mockResolvedValueOnce({ getVideoTracks: () => [track], getTracks: () => [track] })
      .mockRejectedValueOnce(new Error('source unavailable'))
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia: acquire } })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const call = new LiveVideoSession({ callId: 'g', provider: 'google', model: 'gemini-3.8-live',
      changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge })
    try {
      await call.select({ kind: 'window', id: 'a', name: 'A' })
      await expect(call.select({ kind: 'window', id: 'b', name: 'B' })).rejects.toThrow('source unavailable')
      expect(track.stop).toHaveBeenCalledOnce()
      expect(media.mock.calls).toEqual([
        [{ callId: 'g', type: 'audio-only', switchingSource: true }],
        [{ callId: 'g', type: 'audio-only' }],
      ])
      expect(media.mock.invocationCallOrder[0]).toBeLessThan(acquire.mock.invocationCallOrder[1]!)
      expect(badge).toHaveBeenCalledExactlyOnceWith('gemini-3.8-live')
    } finally {
      call.close()
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  })

  it.each(['google', 'google-vertex', 'qwen', 'doubao_voice', 'local-8099'])('paces %s JPEG video independently of the HD tap, retaining the latest change only', async provider => {
    vi.useFakeTimers()
    const track = { stop: vi.fn() }
    const pendingTrack = { stop: vi.fn() }
    let pixel = 0
    const pushLiveVideoFrameTap = vi.fn()
    const doubao = provider === 'doubao_voice'
    const model = doubao ? 'doubao-seed-realtime-1.0' : provider === 'qwen' ? 'qwen3.8-omni-flash-realtime'
      : provider === 'local-8099' ? 'local-omni' : 'gemini-4-live'
    const media = vi.fn().mockResolvedValue({ model })
    vi.stubGlobal('workbench', { pushLiveVideoFrameTap, liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    let resolveFeed!: (stream: MediaStream) => void
    const feed = new Promise<MediaStream>(resolve => { resolveFeed = resolve })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getDisplayMedia: vi.fn(async () => ({ getVideoTracks: () => [track], getTracks: () => [track] })),
      getUserMedia: vi.fn(() => feed),
    } })
    const draw = vi.fn()
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: draw, getImageData: () => ({ data: new Uint8ClampedArray([pixel,0,0,0]) }),
    } as unknown as CanvasRenderingContext2D)
    const jpeg = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/AA==')
    const width = vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1920)
    const height = vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1080)
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    if (provider === 'qwen') {
      jpeg.mockImplementation((_format, quality) => quality === 0.84
        ? 'data:image/jpeg;base64,/9j/' + 'A'.repeat(262144) : 'data:image/jpeg;base64,/9j/AA==')
    }
    const frameState = vi.fn()
    const call = new LiveVideoSession({ callId: 'g', provider, model, frameState, changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    try {
      await call.select({ kind: 'browser', id: 'a', name: 'Board' })
      await vi.advanceTimersByTimeAsync(1600)
      expect(frameState.mock.calls.map(([, state]) => state)).toEqual(['ready', 'sending'])
      expect(media).toHaveBeenCalledOnce()
      expect(media).toHaveBeenCalledWith({ callId: 'g', type: 'frame', data: '/9j/AA==' })
      if (provider === 'qwen') expect(jpeg).toHaveBeenCalledWith('image/jpeg', 0.65)
      expect(pushLiveVideoFrameTap).toHaveBeenCalledOnce()
      expect(pushLiveVideoFrameTap).toHaveBeenCalledWith({ callId: 'g', tabAudioAvailable: false, frame: expect.objectContaining({
        width: 1920, height: 1080, sourceKind: 'tab', data: '/9j/AA==',
      }) })
      if (doubao) expect(jpeg).toHaveBeenCalledWith('image/jpeg', 0.75)
      expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, doubao ? 1280 : 1024, doubao ? 720 : 576)
      pixel = 64
      await vi.advanceTimersByTimeAsync(500)
      expect(media).toHaveBeenCalledTimes(2)
      jpeg.mockReturnValue('data:image/jpeg;base64,/9j/AQ==')
      pixel = 128
      await vi.advanceTimersByTimeAsync(500)
      expect(media).toHaveBeenCalledTimes(doubao ? 3 : 2)
      expect(pushLiveVideoFrameTap).toHaveBeenCalledTimes(3)
      jpeg.mockReturnValue('data:image/jpeg;base64,/9j/Ag==')
      pixel = 192
      await vi.advanceTimersByTimeAsync(500)
      expect(media).toHaveBeenCalledTimes(doubao ? 4 : 3)
      expect(media).toHaveBeenLastCalledWith({ callId: 'g', type: 'frame', data: '/9j/Ag==' })
      // A final change before the next send slot must arrive even if motion stops.
      pixel = 224
      await vi.advanceTimersByTimeAsync(500)
      expect(media).toHaveBeenCalledTimes(doubao ? 5 : 3)
      await vi.advanceTimersByTimeAsync(2500)
      expect(media).toHaveBeenCalledTimes(doubao ? 5 : 4)
      if (provider === 'google' || doubao) {
        media.mockResolvedValueOnce({ model, frameRetryMs: 25 })
        pixel = 252
        // Current fake clock is 6100 ms. The next poll runs at 6500 ms.
        const previous = doubao ? 5 : 4
        await vi.advanceTimersByTimeAsync(400)
        expect(media).toHaveBeenCalledTimes(previous + 1)
        jpeg.mockReturnValue('data:image/jpeg;base64,/9j/Aw==')
        await vi.advanceTimersByTimeAsync(24)
        expect(media).toHaveBeenCalledTimes(previous + 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(media).toHaveBeenCalledTimes(previous + 2)
        expect(media).toHaveBeenLastCalledWith({ callId: 'g', type: 'frame', data: '/9j/Aw==' })
        await vi.advanceTimersByTimeAsync(1575)
        expect(media).toHaveBeenCalledTimes(previous + 2)
        expect(pushLiveVideoFrameTap).toHaveBeenCalledTimes(6)
      }
      expect(frameState).toHaveBeenCalledTimes(2)
      const pending = call.select({ kind: 'camera', id: 'lab', name: 'Lab' })
      await vi.advanceTimersByTimeAsync(0)
      call.close()
      resolveFeed({ getTracks: () => [pendingTrack] } as unknown as MediaStream)
      await pending
      expect(track.stop).toHaveBeenCalledOnce()
      expect(pushLiveVideoFrameTap).toHaveBeenLastCalledWith({ callId: 'g', frame: null })
      expect(pendingTrack.stop).toHaveBeenCalledOnce()
    } finally {
      call.close()
      for (const spy of [context,jpeg,width,height,play]) spy.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each(['close', 'deliver'])('sends the latest model JPEG independently and settles HD refreshes once on %s', async action => {
    vi.useFakeTimers()
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const track = { stop: vi.fn() }
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] }
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia: async () => stream } })
    const blobs: BlobCallback[] = []
    let pixel = 1
    vi.stubGlobal('OffscreenCanvas', class {})
    const hd = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => { blobs.push(callback) })
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => 'data:image/jpeg;base64,/9j/' + pixel)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([pixel, 0, 0, 0]) }),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1920)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1080)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const tap = vi.fn(), frameState = vi.fn()
    const media = vi.fn(async (_input: { data: string }) => ({}))
    vi.stubGlobal('workbench', { pushLiveVideoFrameTap: tap, liveVideoSources: async () => [], liveVoiceMedia: media })
    const call = new LiveVideoSession({ callId: 'timing', provider: 'google', model: 'gemini-4-live',
      changed: vi.fn(), frameState, playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    const bytes = new Uint8Array([255, 216, 255]).buffer
    try {
      await call.select({ kind: 'window', id: 'A', name: 'A' })
      await vi.advanceTimersByTimeAsync(0)
      expect(blobs).toHaveLength(1)
      expect(media.mock.calls.map(([value]) => value.data)).toEqual(['/9j/1'])
      expect(media.mock.invocationCallOrder[0]).toBeLessThan(hd.mock.invocationCallOrder[0]!)
      pixel = 2
      call.refreshFrame('next')
      await vi.advanceTimersByTimeAsync(500)
      pixel = 3
      call.refreshFrame('also-next')
      await vi.advanceTimersByTimeAsync(499)
      expect(media).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(media.mock.calls.map(([value]) => value.data)).toEqual(['/9j/1', '/9j/3'])
      expect(blobs).toHaveLength(1)
      expect(tap).not.toHaveBeenCalled()
      blobs.shift()!(Object.assign(new Blob(), { arrayBuffer: async () => bytes }))
      await vi.advanceTimersByTimeAsync(0)
      expect(blobs).toHaveLength(1)
      expect(tap).toHaveBeenCalledOnce()
      expect(tap.mock.calls[0]![0]).not.toHaveProperty('refreshId')
      expect(frameState.mock.calls.map(([, state]) => state)).toEqual(['ready', 'sending'])
      let finish!: () => void
      const pending = new Promise<ArrayBuffer>(resolve => { finish = () => resolve(bytes) })
      const read = vi.fn(() => pending)
      blobs.shift()!(Object.assign(new Blob(), { arrayBuffer: read }))
      await vi.advanceTimersByTimeAsync(0)
      expect(read).toHaveBeenCalledOnce()
      if (action === 'close') call.close()
      finish()
      await vi.advanceTimersByTimeAsync(1000)
      expect(tap.mock.calls.slice(1).map(([message]) => message)).toEqual([
        ...(action === 'close' ? [
          { callId: 'timing', frame: null },
          { callId: 'timing', refreshId: 'next', unchanged: true },
        ] : [expect.objectContaining({ refreshId: 'next', frame: expect.objectContaining({ data: '/9j/' }) })]),
        { callId: 'timing', refreshId: 'also-next', unchanged: true },
      ])
      expect(blobs).toHaveLength(0)
      expect(media).toHaveBeenCalledTimes(2)
    } finally {
      call.close()
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retires pending encodes, refreshes, track events and media replies even when a picker reuses the stream', async () => {
    vi.useFakeTimers()
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const track = { stop: vi.fn(), onended: () => {} }
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] }
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia: async () => stream } })
    const blobs: BlobCallback[] = []
    vi.stubGlobal('OffscreenCanvas', class {})
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => { blobs.push(callback) })
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([1, 0, 0, 0]) }),
    } as unknown as CanvasRenderingContext2D)
    const width = vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(0)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(180)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const arrayBuffer = vi.fn(async () => new Uint8Array([255, 216, 255]).buffer)
    const blob = Object.assign(new Blob(), { arrayBuffer })
    let finish!: (response: LiveMediaResponse) => void
    const pending = new Promise<LiveMediaResponse>(resolve => { finish = resolve })
    const frame = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({})
    const tap = vi.fn(), badge = vi.fn(), frameState = vi.fn(), failed = vi.fn()
    vi.stubGlobal('workbench', {
      pushLiveVideoFrameTap: tap, liveVideoSources: async () => [],
      liveVoiceMedia: (message: { type: string }) => message.type === 'frame' ? frame() : Promise.resolve({}),
    })
    const call = new LiveVideoSession({ callId: 'reuse', provider: 'google', model: 'gemini-4-live',
      changed: vi.fn(), frameState, playback: vi.fn(), failed, badge })
    const share = (id: string) => call.select({ kind: 'window', id, name: id })
    try {
      await share('A')
      width.mockReturnValue(320)
      call.refreshFrame('encoding')
      call.refreshFrame('queued')
      expect(blobs).toHaveLength(1)
      await share('B')
      expect(tap.mock.calls.map(([message]) => message)).toEqual([
        { callId: 'reuse', frame: null },
        { callId: 'reuse', refreshId: 'encoding', unchanged: true },
        { callId: 'reuse', refreshId: 'queued', unchanged: true },
      ])
      blobs.shift()!(blob)
      await vi.advanceTimersByTimeAsync(0)
      expect(arrayBuffer).not.toHaveBeenCalled()
      expect(frameState).not.toHaveBeenCalled()
      expect(tap).toHaveBeenCalledTimes(3)
      blobs.shift()!(blob)
      await vi.advanceTimersByTimeAsync(0)
      expect(frame).toHaveBeenCalledOnce()
      const ended = track.onended
      await share('C')
      ended()
      finish({ model: 'retired', frameRetryMs: 5000 })
      blobs.shift()!(blob)
      await vi.advanceTimersByTimeAsync(999)
      expect(frame).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(frame).toHaveBeenCalledTimes(2)
      expect(frameState.mock.calls.map(([, state]) => state)).toEqual(['ready', 'ready', 'sending'])
      expect(tap.mock.calls.flatMap(([message]) => message.frame?.title ?? [])).toEqual(['B', 'C'])
      expect(badge).not.toHaveBeenCalled()
      expect(failed).not.toHaveBeenCalled()
    } finally {
      call.close()
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refreshes the HD tap immediately on demand bypassing poll cooldowns and acknowledges unchanged frames', async () => {
    vi.useFakeTimers()
    const resizeWidth = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set')
    const resizeHeight = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set')
    let pixel = 10
    const pushLiveVideoFrameTap = vi.fn()
    const media = vi.fn(async () => ({}))
    const track = { stop: vi.fn(), getSettings: () => ({ width: 1920, height: 1080 }) }
    vi.stubGlobal('workbench', { pushLiveVideoFrameTap, liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getDisplayMedia: vi.fn(async () => ({ getVideoTracks: () => [track], getTracks: () => [track] })),
    } })
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray([pixel, 0, 0, 255]) }),
    } as unknown as CanvasRenderingContext2D)
    const jpeg = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/jpeg;base64,/9j/FIRST==')
    const width = vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1920)
    const height = vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1080)
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const call = new LiveVideoSession({
      callId: 'rtc-refresh', provider: 'google', model: 'gemini-4-live',
      changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn(),
    })
    try {
      await call.select({ kind: 'window', id: 'w', name: 'Edge' })
      await vi.advanceTimersByTimeAsync(0)
      expect(pushLiveVideoFrameTap).toHaveBeenCalledTimes(1)
      resizeWidth.mockClear()
      resizeHeight.mockClear()

      // Advance only 50 ms (well inside the 500 ms poll cooldown): unchanged frame acks without re-encoding.
      await vi.advanceTimersByTimeAsync(50)
      call.refreshFrame('req-same')
      await vi.advanceTimersByTimeAsync(0)
      expect(pushLiveVideoFrameTap).toHaveBeenLastCalledWith({
        callId: 'rtc-refresh', refreshId: 'req-same', unchanged: true,
      })

      // Screen unlocks 50 ms later (still inside cooldown): refreshFrame bypasses cooldown and delivers fresh HD frame.
      pixel = 200
      jpeg.mockReturnValue('data:image/jpeg;base64,/9j/FRESH==')
      await vi.advanceTimersByTimeAsync(50)
      call.refreshFrame('req-changed')
      await vi.advanceTimersByTimeAsync(0)
      expect(pushLiveVideoFrameTap).toHaveBeenLastCalledWith(expect.objectContaining({
        callId: 'rtc-refresh',
        refreshId: 'req-changed',
        frame: expect.objectContaining({ data: '/9j/FRESH==', width: 1920, height: 1080 }),
      }))
      expect(resizeWidth).not.toHaveBeenCalled()
      expect(resizeHeight).not.toHaveBeenCalled()

      width.mockReturnValue(1280)
      height.mockReturnValue(720)
      call.refreshFrame('req-resized')
      await vi.advanceTimersByTimeAsync(0)
      expect(pushLiveVideoFrameTap).toHaveBeenLastCalledWith(expect.objectContaining({
        refreshId: 'req-resized', frame: expect.objectContaining({ width: 1280, height: 720 }),
      }))
    } finally {
      call.close()
      for (const spy of [context, jpeg, width, height, play, resizeWidth, resizeHeight]) spy.mockRestore()
      vi.useRealTimers()
    }
  })
})
