// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveVideoSource, LiveVoiceEventDto, LiveVoiceStartResultDto } from '@shared/contracts/voiceRouting'
import type { LiveIslandControlAction } from '@shared/live/liveIslandState'
import { GaplessPcmPlayer } from './liveAudioBridge'
import { LiveVideoAudioInput } from './liveVideoAudioInput'
import { LiveVideoSession } from './liveVideoSession'
import {
  getLiveVoiceRuntimeSnapshot, hangupGlobalLiveVoiceCall, refreshLiveVoiceAudioDevices,
  resetGlobalLiveVoiceForTesting, retryLiveVoiceMicrophone, selectLiveVoiceInputDevice, selectLiveVoiceOutputDevice,
  selectLiveVideoSource, startGlobalLiveVoiceCall, toggleLiveVoiceMicMute,
} from './liveVoiceController'
import { publishVoicePersonalPreferences } from './voicePersonalPreferences'

function capture(rate: number) {
  const track = Object.assign(new EventTarget(), {
    label: 'Headset', readyState: 'live', enabled: true, muted: false, stop: vi.fn(),
    getSettings: () => ({ sampleRate: rate, sampleSize: 16, channelCount: 1, autoGainControl: true,
      echoCancellation: false, noiseSuppression: false, deviceId: 'private-device' }),
  })
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  return { track, stream, end: () => {
    track.readyState = 'ended'
    track.dispatchEvent(new Event('ended'))
  } }
}

async function setup(input = 'headset', paired = false, route?: Partial<LiveVoiceStartResultDto>) {
  const original = capture(48_000)
  const replacement = capture(16_000)
  let online = true
  let systemOnSpeakers = false
  const getUserMedia = vi.fn(async (_request: MediaStreamConstraints) => replacement.stream)
    .mockResolvedValueOnce(original.stream)
  const devices = Object.assign(new EventTarget(), {
    getUserMedia,
    enumerateDevices: vi.fn(async () => [
      ...['audioinput', 'audiooutput'].map(kind => ({ kind, deviceId: 'default',
        label: online && !systemOnSpeakers ? 'Default Headset' : 'Default Monitor',
        groupId: paired && online && !systemOnSpeakers ? 'paired' : '',
      })),
      { kind: 'audioinput', deviceId: 'other', label: 'Microphone' },
      ...(online ? [
        { kind: 'audioinput', deviceId: 'headset', label: 'Headset', groupId: 'paired' },
        { kind: 'audiooutput', deviceId: 'earphones', label: 'Headset', groupId: 'paired' },
      ] : []),
    ]),
  })
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } })
  type Processor = { onaudioprocess: null | ((e: { inputBuffer: { getChannelData(): Float32Array } }) => void) }
  const processors: Processor[] = []
  vi.stubGlobal('navigator', { mediaDevices: devices })
  vi.stubGlobal('AudioContext', class {
    state = 'running'
    sampleRate = 24000
    destination = {}
    createGain = node
    createMediaStreamSource = node
    createScriptProcessor() {
      const processor = { ...node(), onaudioprocess: null }
      processors.push(processor)
      return processor
    }
    close = async () => {}
  })
  const media = vi.fn(async (_payload: unknown) => ({}))
  const send = vi.fn()
  const start = vi.fn(async () => ({
    ok: true, callId: 'live-audio', provider: 'openai', model: 'gpt-realtime-2.1-mini',
    channelId: 'openai', recordingMode: 'transcript_only', inputSampleRate: 24000, ...route,
  }))
  let notify: (event: LiveVoiceEventDto) => void = () => {}
  let command: (action: LiveIslandControlAction) => void = () => {}
  const control = vi.fn()
  const sources = vi.fn(async (_input: { source?: LiveVideoSource | null; voiceToken?: string }): Promise<LiveVideoSource[]> => [])
  vi.stubGlobal('workbench', {
    startLiveVoiceCall: start, stopLiveVoiceCall: async () => true,
    liveVoiceMedia: media, liveVideoSources: sources, sendLiveVoiceAudio: send,
    controlLiveIsland: control, onLiveIslandCommand: (callback: typeof command) => { command = callback; return () => {} },
    onLiveVoiceEvent: (callback: typeof notify) => { notify = callback; return () => {} },
  })
  const sink = vi.spyOn(GaplessPcmPlayer.prototype, 'setSinkId').mockResolvedValue(true)
  const recorder = vi.spyOn(GaplessPcmPlayer.prototype, 'attachRecordingMicStream')
  const video = vi.spyOn(LiveVideoSession.prototype, 'microphone')
  publishVoicePersonalPreferences({ microphoneDeviceId: input })
  await startGlobalLiveVoiceCall({ sessionId: 'test-audio' })
  expect(getLiveVoiceRuntimeSnapshot().status).toBe('listening')
  return {
    original, replacement, getUserMedia, devices, media, send, start, sink, recorder, video, notify, control, command, sources,
    setOnline: (value: boolean) => { online = value },
    changeDefault: () => { systemOnSpeakers = true },
    samples: (index: number) => processors[index]?.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.4) },
    }),
  }
}

describe('live audio endpoint recovery', () => {
  afterEach(async () => {
    await resetGlobalLiveVoiceForTesting()
    publishVoicePersonalPreferences({ microphoneDeviceId: 'default' })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('overlaps label discovery with signaling, but never captures audio on a rejected call', async () => {
    let rejectCall!: () => void
    const start = vi.fn(() => new Promise(resolve => { rejectCall = () => resolve({ ok: false }) }))
    const getUserMedia = vi.fn()
    const enumerateDevices = vi.fn(async () => [])
    const devices = Object.assign(new EventTarget(), { getUserMedia, enumerateDevices })
    const remove = vi.spyOn(devices, 'removeEventListener')
    vi.stubGlobal('navigator', { mediaDevices: devices })
    vi.stubGlobal('workbench', { startLiveVoiceCall: start, onLiveVoiceEvent: () => () => {} })
    const dialing = startGlobalLiveVoiceCall({ sessionId: 'declined' })
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(enumerateDevices).toHaveBeenCalledOnce()
    expect(getUserMedia).not.toHaveBeenCalled()
    rejectCall()
    await dialing
    expect(remove).toHaveBeenCalledWith('devicechange', expect.any(Function))
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it.each(['hangup', 'ended', 'error', 'replace'] as const)('retires the shared stream on %s and offers a new source on redial', async reason => {
    const route = { provider: 'google', channelId: 'google', model: 'gemini-4-live', videoAvailable: true } as const
    const h = await setup('headset', false, route)
    const track = { readyState: 'live', stop: vi.fn(() => { track.readyState = 'ended' }) }
    const stream = { getTracks: () => [track], getVideoTracks: () => [track] }
    Object.assign(h.devices, { getDisplayMedia: vi.fn(async () => stream) })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    await selectLiveVideoSource({ kind: 'window', id: 'window:123:0', name: 'Test' })
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ videoStream: stream, videoFrameState: 'capturing' })
    if (reason === 'hangup') await hangupGlobalLiveVoiceCall()
    if (reason === 'error' || reason === 'ended') {
      h.notify({ type: 'status', callId: 'live-audio', status: reason, endedAt: Date.now(), detail: 'ended by peer' })
      expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ status: reason, videoSource: null, videoStream: null })
      if (reason === 'error') expect(getLiveVoiceRuntimeSnapshot().errorMessage).toBe('ended by peer')
    }
    h.start.mockResolvedValueOnce({ ...route, ok: true, callId: 'second', inputSampleRate: 24000, recordingMode: 'transcript_only' })
    await startGlobalLiveVoiceCall({ sessionId: 'second-session', forceReplace: true,
      callChoice: { mode: 'video', channelId: route.channelId, model: route.model, screenReplies: true } })
    expect(track.stop).toHaveBeenCalled()
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({
      callId: 'second', status: 'listening', videoPickerRequestNonce: 1, videoSource: null, videoStream: null, shareAudioEnabled: false,
    })
  })

  it.each(['stop', 'miss', 'reject', 'manual', 'newer', 'picker', 'unavailable', 'hangup'] as const)(
    'retires an automatic source enumeration after %s without picking or focusing', async mode => {
      const h = await setup('headset', false, { provider: 'local-test', channelId: 'local-test', model: 'my-custom-voice-v1', videoAvailable: true })
      const callId = 'live-audio'
      const screen = { kind: 'screen' as const, id: 'screen:1:0', name: 'Screen', primary: true }
      const manual = { kind: 'window' as const, id: 'window:42:0', name: 'Manual' }
      const voice = (voiceToken: string) => h.command({ type: 'request-video', callId, request: { action: 'share_screen' }, voiceToken })
      const select = vi.spyOn(LiveVideoSession.prototype, 'select').mockResolvedValue()
      let settle!: () => void
      h.sources.mockImplementationOnce(() => new Promise((resolve, reject) => {
        settle = () => mode === 'reject' ? reject(new Error('cancelled')) : resolve(mode === 'miss' ? [] : [screen])
      }))
      voice('old')
      expect(h.sources).toHaveBeenCalledOnce()
      if (mode === 'manual') await selectLiveVideoSource(manual)
      else if (mode === 'newer') { h.sources.mockResolvedValueOnce([screen]); voice('new') }
      else if (mode === 'picker') h.command({ type: 'open-video-picker', callId })
      else if (mode === 'unavailable') {
        h.notify({ type: 'video_available', callId, available: false })
        h.notify({ type: 'video_available', callId, available: true })
      } else if (mode === 'hangup') await hangupGlobalLiveVoiceCall()
      else h.command({ type: 'stop-video', callId })
      settle()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(select.mock.calls.map(([source, token]) => [source?.id ?? null, token])).toEqual(
        mode === 'manual' ? [[manual.id, undefined]] : mode === 'newer' ? [[screen.id, 'new']]
          : ['stop', 'miss', 'reject'].includes(mode) ? [[null, undefined]] : [])
      expect(h.control).not.toHaveBeenCalled()
      expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ voiceVideoRequest: null, videoPickerRequestNonce: mode === 'picker' ? 1 : 0 })
    })

  it.each(['grant', 'capture'] as const)('does not finish a stale automatic selection waiting on %s', async phase => {
    const h = await setup('headset', false, { provider: 'google', channelId: 'google', model: 'gemini-4-live', videoAvailable: true })
    const callId = 'live-audio'
    const screen = { kind: 'screen' as const, id: 'screen:1:0', name: 'Screen', primary: true }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const track = { readyState: 'live', stop: vi.fn() }
    const getDisplayMedia = vi.fn(async () => {
      await gate
      return { getTracks: () => [track], getVideoTracks: () => [track] }
    })
    Object.assign(h.devices, { getDisplayMedia })
    h.sources.mockResolvedValueOnce([screen]).mockImplementationOnce(async () => {
      if (phase === 'grant') await gate
      return []
    })
    h.command({ type: 'request-video', callId, request: { action: 'share_screen' }, voiceToken: 'old' })
    if (phase === 'grant') await vi.waitFor(() => expect(h.sources).toHaveBeenCalledTimes(2))
    else await vi.waitFor(() => expect(getDisplayMedia).toHaveBeenCalledOnce())
    h.command({ type: 'request-video', callId, request: { action: 'share_camera' } })
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getDisplayMedia).toHaveBeenCalledTimes(phase === 'capture' ? 1 : 0)
    expect(track.stop).toHaveBeenCalledTimes(phase === 'capture' ? 1 : 0)
    expect(h.control).not.toHaveBeenCalled()
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({
      videoSource: null, videoStream: null, voiceVideoRequest: { request: { action: 'share_camera' } }, videoPickerRequestNonce: 1,
    })
  })

  it('tracks negotiated loopback video changes without reopening a revoked capture', async () => {
    const select = vi.spyOn(LiveVideoSession.prototype, 'select').mockResolvedValue()
    const close = vi.spyOn(LiveVideoSession.prototype, 'close')
    const { notify } = await setup('headset', false, { provider: 'local-test', channelId: 'local-test',
      model: 'my-custom-voice-v1', videoAvailable: false })
    const source = { kind: 'camera' as const, id: 'camera', name: 'Camera' }
    const change = (available: boolean, callId = 'live-audio') => notify({ type: 'video_available', available, callId })
    change(true, 'other-call')
    expect(getLiveVoiceRuntimeSnapshot().videoAvailable).toBe(false)
    await selectLiveVideoSource(source)
    expect(select).not.toHaveBeenCalled()
    change(true)
    expect(getLiveVoiceRuntimeSnapshot().videoAvailable).toBe(true)
    await selectLiveVideoSource(source)
    expect(select).toHaveBeenCalledOnce()
    change(false)
    expect(close).toHaveBeenCalledOnce()
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ videoAvailable: false, status: 'listening' })
    await selectLiveVideoSource(source)
    change(true)
    expect(select).toHaveBeenCalledOnce()
  })

  it('retains an unplugged pair, restores voice, recording and RTC, and only reports a real signal after unmute', async () => {
    const h = await setup()
    await selectLiveVoiceOutputDevice('earphones')
    h.setOnline(false)
    h.original.end()
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia).toHaveBeenCalledTimes(1)
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({
      selectedInputDeviceId: 'headset', selectedOutputDeviceId: 'earphones', micLevel: 0, micIssue: 'missing',
    })
    toggleLiveVoiceMicMute()
    h.setOnline(true)
    h.devices.dispatchEvent(new Event('devicechange'))
    await vi.waitFor(() => expect(h.original.track.stop).toHaveBeenCalledOnce())
    expect(h.video).toHaveBeenLastCalledWith(h.replacement.stream, 'Headset')
    expect(h.media.mock.calls.map(([m]) => m).filter(m => (m as { type: string }).type === 'audio-capture'))
      .toEqual([48000, 16000].map(micSampleRate => ({
        type: 'audio-capture', callId: 'live-audio', capture: { micSampleRate, micChannels: 1, micSampleSize: 16,
          contextSampleRate: 24000, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
      })))
    expect(h.recorder).toHaveBeenLastCalledWith(h.replacement.stream)
    expect(h.sink).toHaveBeenCalledTimes(2)
    expect(h.sink).toHaveBeenLastCalledWith('earphones')
    expect(h.replacement.track.enabled).toBe(false)
    expect(getLiveVoiceRuntimeSnapshot().micIssue).toBeNull()
    h.samples(1)
    expect(h.send).not.toHaveBeenCalled()
    const signal = { type: 'audio-device', callId: 'live-audio', event: 'input_signal' }
    expect(h.media).not.toHaveBeenCalledWith(signal)
    toggleLiveVoiceMicMute()
    h.samples(1)
    expect(h.send).toHaveBeenCalledOnce()
    expect(h.media).toHaveBeenCalledWith(signal)
    expect(h.start).toHaveBeenCalledOnce()
  })

  it('observes track interruption and resumption without overriding user mute or restarting the call', async () => {
    const h = await setup()
    const { track } = h.original
    track.muted = true
    track.dispatchEvent(new Event('mute'))
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ micIssue: 'interrupted', muted: false })
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia).toHaveBeenCalledOnce()
    track.muted = false
    track.dispatchEvent(new Event('unmute'))
    expect(getLiveVoiceRuntimeSnapshot().micIssue).toBeNull()
    expect(h.media.mock.calls.map(([p]) => p).filter(p => (p as { type: string }).type === 'audio-device'))
      .toEqual(['input_interrupted', 'input_resumed'].map(event => ({ type: 'audio-device', callId: 'live-audio', event })))
    toggleLiveVoiceMicMute()
    track.dispatchEvent(new Event('unmute'))
    await retryLiveVoiceMicrophone()
    expect(h.replacement.track.enabled).toBe(false)
    expect(h.getUserMedia.mock.lastCall?.[0].audio).toMatchObject({ deviceId: { exact: 'headset' } })
    track.muted = true
    track.dispatchEvent(new Event('mute'))
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ micIssue: null, muted: true })
    expect(h.start).toHaveBeenCalledOnce()
  })

  it('retires an opening tab mixer before a second tab starts and ignores late audio callbacks', async () => {
    const tab = () => {
      const audio = { enabled: true, stop: vi.fn(), onended: null as (() => void) | null }
      const video = { stop: vi.fn() }
      return { audio, getTracks: () => [video, audio], getAudioTracks: () => [audio], getVideoTracks: () => [video] }
    }
    const first = tab(), second = tab()
    const getDisplayMedia = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const controlLiveIsland = vi.fn(async () => true)
    const pushLiveVideoFrameTap = vi.fn()
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })
    vi.stubGlobal('workbench', { controlLiveIsland, pushLiveVideoFrameTap, liveVideoSources: async () => [], liveVoiceMedia: async () => ({}) })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.stubGlobal('MediaStream', class {})
    const destination = () => {
      const track = { stop: vi.fn(), onended: null as (() => void) | null }
      return { track, stream: { getAudioTracks: () => [track] } }
    }
    const old = destination(), current = destination()
    const close = vi.fn(async () => {})
    const connect = vi.fn(), disconnect = vi.fn()
    let resume!: () => void
    let count = 0
    vi.stubGlobal('AudioContext', class {
      output = count++ === 0 ? old : current
      state = this.output === old ? 'suspended' : 'running'
      resume = () => new Promise<void>(done => { resume = () => { this.state = 'running'; done() } })
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })
      createMediaStreamDestination = () => this.output
      createMediaStreamSource = () => ({ connect, disconnect })
      close = close
    })
    const mixShare = vi.fn()
    const video = new LiveVideoSession({ callId: 'share', provider: 'google', model: 'gemini-4-live', mixShare,
      playback: vi.fn(), failed: vi.fn(), badge: vi.fn(), changed: vi.fn() })
    try {
      await video.select({ kind: 'browser', id: 'first', name: 'first' })
      const enabling = video.setShareAudio(true)
      const ended = first.audio.onended!
      const staleMix = old.track.onended!
      await video.select({ kind: 'browser', id: 'second', name: 'second' })
      expect(first.audio.onended).toBeNull()
      expect(old.track.onended).toBeNull()
      expect(old.track.stop).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
      expect(second.audio.enabled).toBe(false)
      await video.setShareAudio(true)
      ended()
      staleMix()
      resume()
      await enabling
      expect(mixShare).not.toHaveBeenCalledWith(old.stream)
      expect(mixShare).toHaveBeenLastCalledWith(current.stream)
      expect(connect).toHaveBeenCalledOnce()
      expect(controlLiveIsland).not.toHaveBeenCalled()
      expect(second.audio.enabled).toBe(true)
      expect(pushLiveVideoFrameTap).toHaveBeenCalledExactlyOnceWith({ callId: 'share', frame: null })
    } finally { video.close() }
    expect(count).toBe(2)
    expect(close).toHaveBeenCalledTimes(2)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(current.track.stop).toHaveBeenCalledOnce()
    expect(first.audio.stop).toHaveBeenCalledOnce()
    expect(second.audio.stop).toHaveBeenCalledOnce()
  })

  it('detaches the RTC input after a late replacement without stopping borrowed microphones', async () => {
    const first = capture(48000), next = capture(16000)
    let finish!: () => void
    const sender = {
      track: null as unknown,
      replaceTrack: vi.fn(async (track: unknown) => { sender.track = track })
        .mockImplementationOnce(track => new Promise<void>(resolve => {
          finish = () => { sender.track = track; resolve() }
        })),
    }
    const input = new LiveVideoAudioInput({ directRtc: true, usesRtcVideo: true, supportsServerNoiseReduction: false }, { callId: 'settle' })
    input.attachSender(sender as unknown as RTCRtpSender)
    input.setMicrophone(first.stream as unknown as MediaStream)
    const opening = input.activateRtc('duplex')
    const replacing = input.setMicrophone(next.stream as unknown as MediaStream)
    input.close(true)
    finish()
    await Promise.all([opening, replacing])
    expect(sender.replaceTrack.mock.calls).toEqual([[first.track], [null]])
    expect(sender.track).toBeNull()
    expect(next.track.enabled).toBe(false)
    expect(first.track.stop).not.toHaveBeenCalled()
    expect(next.track.stop).not.toHaveBeenCalled()
  })

  it('reports a disabled track even without an event and allows explicit recovery after a failed retry', async () => {
    vi.useFakeTimers()
    try {
      const h = await setup()
      h.original.track.enabled = false
      await vi.advanceTimersByTimeAsync(1100)
      expect(getLiveVoiceRuntimeSnapshot().micIssue).toBe('interrupted')
      expect(h.original.track.enabled).toBe(false)
      h.getUserMedia.mockRejectedValueOnce(new Error('not available'))
      await retryLiveVoiceMicrophone()
      expect(getLiveVoiceRuntimeSnapshot().micIssue).toBe('failed')
      expect(h.original.track.stop).not.toHaveBeenCalled()
      await retryLiveVoiceMicrophone()
      expect(getLiveVoiceRuntimeSnapshot().micIssue).toBeNull()
      expect(h.video).toHaveBeenLastCalledWith(h.replacement.stream, 'Default Headset')
      expect(h.start).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it('does not capture a fallback device after a failed explicit switch', async () => {
    const h = await setup()
    h.getUserMedia.mockRejectedValueOnce(new Error('not ready'))
    await selectLiveVoiceInputDevice('other')
    expect(h.getUserMedia).toHaveBeenCalledTimes(2)
    expect(h.original.track.stop).not.toHaveBeenCalled()
    expect(getLiveVoiceRuntimeSnapshot().selectedInputDeviceId).toBe('headset')
    expect(h.media).toHaveBeenCalledWith({ type: 'audio-device', callId: 'live-audio', event: 'input_failed' })
  })

  it('keeps the old sender, recording and track listeners when RTC refuses a replacement', async () => {
    const h = await setup()
    vi.spyOn(LiveVideoSession.prototype, 'sendsAudioViaRtc', 'get').mockReturnValue(true)
    h.video.mockRejectedValueOnce(new Error('replaceTrack failed'))
    await retryLiveVoiceMicrophone()
    expect(h.video).toHaveBeenLastCalledWith(h.original.stream, 'Default Headset')
    expect(h.recorder).toHaveBeenLastCalledWith(h.original.stream)
    expect(h.original.track.stop).not.toHaveBeenCalled()
    expect(h.original.track.enabled).toBe(true)
    expect(h.replacement.track.stop).toHaveBeenCalledOnce()
    expect(getLiveVoiceRuntimeSnapshot().micIssue).toBe('failed')
    h.original.track.muted = true
    h.original.track.dispatchEvent(new Event('mute'))
    expect(getLiveVoiceRuntimeSnapshot().micIssue).toBe('interrupted')
  })

  it('keeps the original microphone error when restoring the old RTC stream also fails', async () => {
    const h = await setup()
    vi.spyOn(LiveVideoSession.prototype, 'sendsAudioViaRtc', 'get').mockReturnValue(true)
    h.video.mockRejectedValueOnce(new Error('replaceTrack failed')).mockRejectedValueOnce(new Error('rollback failed'))
    await selectLiveVoiceInputDevice('other')
    expect(h.video).toHaveBeenLastCalledWith(h.original.stream, 'Default Headset')
    expect(h.replacement.track.stop).toHaveBeenCalledOnce()
    expect(h.original.track.stop).not.toHaveBeenCalled()
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ selectedInputDeviceId: 'headset', errorMessage: 'replaceTrack failed', micIssue: 'failed' })
  })

  it.each(['mute', 'hangup'])('respects %s while the RTC sender is still switching tracks', async action => {
    const h = await setup()
    vi.spyOn(LiveVideoSession.prototype, 'sendsAudioViaRtc', 'get').mockReturnValue(true)
    let finish!: () => void
    h.video.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = retryLiveVoiceMicrophone()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(h.replacement.track.enabled).toBe(false)
    if (action === 'mute') {
      toggleLiveVoiceMicMute()
      expect(h.original.track.enabled).toBe(false)
    } else {
      await hangupGlobalLiveVoiceCall()
      expect(h.replacement.track.stop).toHaveBeenCalledOnce()
    }
    finish()
    await pending
    expect(h.original.track.stop).toHaveBeenCalledOnce()
    expect(h.replacement.track.enabled).toBe(false)
    if (action === 'mute') {
      expect(h.recorder).toHaveBeenLastCalledWith(h.replacement.stream)
      toggleLiveVoiceMicMute()
      expect(h.replacement.track.enabled).toBe(true)
    } else expect(h.recorder).not.toHaveBeenCalledWith(h.replacement.stream)
  })

  it('disposes an old microphone candidate without attaching it to a redialed call', async () => {
    const h = await setup()
    const obsolete = capture(48_000)
    let finish!: () => void
    h.getUserMedia.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(obsolete.stream) }))
    const pending = retryLiveVoiceMicrophone()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await hangupGlobalLiveVoiceCall()
    const started = await h.start.mock.results[0]!.value
    h.start.mockResolvedValueOnce({ ...started, callId: 'redial' })
    await startGlobalLiveVoiceCall({ sessionId: 'test-audio' })
    finish()
    await pending
    h.original.end()
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ callId: 'redial', micIssue: null, status: 'listening' })
    expect(h.recorder).not.toHaveBeenCalledWith(obsolete.stream)
    expect(h.recorder).toHaveBeenLastCalledWith(h.replacement.stream)
    expect(obsolete.track.stop).toHaveBeenCalledOnce()
    expect(h.replacement.track.stop).not.toHaveBeenCalled()
    expect(h.getUserMedia).toHaveBeenCalledTimes(3)
  })

  it('follows the latest default when Windows changes it during a pending reconnect', async () => {
    const h = await setup('default')
    const obsolete = capture(48_000)
    let finish!: () => void
    h.getUserMedia.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(obsolete.stream) }))
    const pending = retryLiveVoiceMicrophone()
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    h.changeDefault()
    const changed = refreshLiveVoiceAudioDevices()
    await vi.waitFor(() => expect(h.media).toHaveBeenCalledWith(expect.objectContaining({ event: 'input_changed' })))
    finish()
    await Promise.all([pending, changed])
    expect(obsolete.track.stop).toHaveBeenCalledOnce()
    expect(h.recorder).not.toHaveBeenCalledWith(obsolete.stream)
    expect(h.recorder).toHaveBeenLastCalledWith(h.replacement.stream)
  })

  it('allows unmuting the original live input after the new default fails to open', async () => {
    const h = await setup('default')
    h.changeDefault()
    h.getUserMedia.mockRejectedValueOnce(new Error('busy'))
    await refreshLiveVoiceAudioDevices()
    expect(getLiveVoiceRuntimeSnapshot().micIssue).toBe('failed')
    toggleLiveVoiceMicMute()
    toggleLiveVoiceMicMute()
    expect(h.original.track.enabled).toBe(true)
    expect(h.original.track.stop).not.toHaveBeenCalled()
  })

  it('detects a new default input endpoint with the same label and never logs the endpoint', async () => {
    const h = await setup('default', true)
    const devices = await h.devices.enumerateDevices()
    h.devices.enumerateDevices.mockResolvedValueOnce([
      ...devices.map(d => d.kind === 'audioinput' && d.deviceId === 'default' ? { ...d, groupId: 'new' } : d),
      { kind: 'audioinput', deviceId: 'new-private-headset', label: 'Headset', groupId: 'new' },
    ])
    await refreshLiveVoiceAudioDevices()
    expect(h.original.track.stop).toHaveBeenCalledOnce()
    expect(h.media).toHaveBeenCalledWith({ type: 'audio-device', callId: 'live-audio', event: 'input_changed' })
    expect(JSON.stringify(h.media.mock.calls)).not.toContain('private')
  })

  it('reopens a changed default microphone even when Chromium keeps the same alias', async () => {
    const h = await setup('default')
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia).toHaveBeenCalledTimes(1)
    h.setOnline(false)
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia).toHaveBeenCalledTimes(2)
    expect(h.sink).toHaveBeenCalledWith('default')
    expect(h.original.track.stop).toHaveBeenCalledOnce()
  })

  it('keeps a known headset private when Windows switches to speakers and leaves them as the default', async () => {
    const h = await setup('default', true)
    const mute = vi.spyOn(GaplessPcmPlayer.prototype, 'setMuted')
    h.changeDefault()
    h.setOnline(false)
    await refreshLiveVoiceAudioDevices()
    expect(mute).toHaveBeenLastCalledWith(true)
    expect(h.original.track.enabled).toBe(false)
    expect(h.getUserMedia).toHaveBeenCalledTimes(1)
    h.setOnline(true)
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia.mock.lastCall?.[0].audio).toMatchObject({ deviceId: { exact: 'headset' } })
    expect(h.sink).toHaveBeenCalledWith('earphones')
    expect(mute).toHaveBeenLastCalledWith(false)
  })

  it('honors a system default change while the original headset remains available', async () => {
    const h = await setup('default', true)
    h.changeDefault()
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia).toHaveBeenCalledTimes(2)
    expect(h.sink).toHaveBeenCalledWith('default')
  })

  it('does not fall back to a different microphone on failed recovery and retries on arrival', async () => {
    const h = await setup()
    h.getUserMedia.mockRejectedValueOnce(new Error('not ready'))
    h.original.end()
    await vi.waitFor(() => expect(h.media).toHaveBeenCalledWith(expect.objectContaining({ event: 'input_failed' })))
    expect(h.getUserMedia).toHaveBeenCalledTimes(2)
    expect(h.getUserMedia.mock.lastCall?.[0].audio).toMatchObject({ deviceId: { exact: 'headset' } })
    await refreshLiveVoiceAudioDevices()
    expect(h.recorder).toHaveBeenLastCalledWith(h.replacement.stream)
  })

  it.each(['hangup', 'selection', 'mute'])('respects a concurrent %s while reopening the mic', async action => {
    const h = await setup()
    const late = capture(48000)
    let finish!: () => void
    h.getUserMedia.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(late.stream) }))
    h.original.end()
    await vi.waitFor(() => expect(h.getUserMedia).toHaveBeenCalledTimes(2))
    if (action === 'hangup') await hangupGlobalLiveVoiceCall()
    else if (action === 'selection') await selectLiveVoiceInputDevice('other')
    else toggleLiveVoiceMicMute()
    finish()
    if (action === 'mute') {
      await vi.waitFor(() => expect(late.track.enabled).toBe(false))
      expect(h.recorder).toHaveBeenLastCalledWith(late.stream)
    } else {
      await vi.waitFor(() => expect(late.track.stop).toHaveBeenCalledOnce())
      expect(h.recorder).not.toHaveBeenCalledWith(late.stream)
      if (action === 'selection') expect(getLiveVoiceRuntimeSnapshot().selectedInputDeviceId).toBe('other')
    }
  })
})
