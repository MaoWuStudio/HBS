// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GaplessPcmPlayer } from './liveAudioBridge'
import { LiveVideoSession } from './liveVideoSession'
import {
  getLiveVoiceRuntimeSnapshot, hangupGlobalLiveVoiceCall, refreshLiveVoiceAudioDevices,
  resetGlobalLiveVoiceForTesting, selectLiveVoiceInputDevice, selectLiveVoiceOutputDevice,
  startGlobalLiveVoiceCall, toggleLiveVoiceMicMute,
} from './liveVoiceController'
import { publishVoicePersonalPreferences } from './voicePersonalPreferences'

function capture(rate: number) {
  const track = Object.assign(new EventTarget(), {
    label: 'Headset', readyState: 'live', enabled: true, stop: vi.fn(),
    getSettings: () => ({ sampleRate: rate, sampleSize: 16, channelCount: 1, autoGainControl: true,
      echoCancellation: false, noiseSuppression: false, deviceId: 'private-device' }),
  })
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  return { track, stream, end: () => {
    track.readyState = 'ended'
    track.dispatchEvent(new Event('ended'))
  } }
}

async function setup(input = 'headset', paired = false) {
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
    channelId: 'openai', recordingMode: 'transcript_only', inputSampleRate: 24000,
  }))
  vi.stubGlobal('workbench', {
    startLiveVoiceCall: start, stopLiveVoiceCall: async () => true,
    liveVoiceMedia: media, liveVideoSources: async () => [], sendLiveVoiceAudio: send,
    onLiveVoiceEvent: () => () => {},
  })
  const sink = vi.spyOn(GaplessPcmPlayer.prototype, 'setSinkId').mockResolvedValue(true)
  const recorder = vi.spyOn(GaplessPcmPlayer.prototype, 'attachRecordingMicStream')
  const video = vi.spyOn(LiveVideoSession.prototype, 'microphone')
  publishVoicePersonalPreferences({ microphoneDeviceId: input })
  await startGlobalLiveVoiceCall({ sessionId: 'test-audio' })
  expect(getLiveVoiceRuntimeSnapshot().status).toBe('listening')
  return {
    original, replacement, getUserMedia, devices, media, send, start, sink, recorder, video,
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

  it('retains an unplugged pair, restores voice, recording and RTC, and only reports a real signal after unmute', async () => {
    const h = await setup()
    await selectLiveVoiceOutputDevice('earphones')
    h.setOnline(false)
    h.original.end()
    await refreshLiveVoiceAudioDevices()
    expect(h.getUserMedia).toHaveBeenCalledTimes(1)
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({
      selectedInputDeviceId: 'headset', selectedOutputDeviceId: 'earphones', micLevel: 0,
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
