// SPDX-License-Identifier: MPL-2.0
import { LiveAudioUplink } from './liveAudioUplink'
import { LiveScreenSender } from './liveScreenSender'
import { LiveVideoSession } from './liveVideoSession'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeMonoWav16, resampleFloat32Mono } from './wavRecorder'
import { stopActiveReplySpeech, toggleReplySpeech, useReplySpeechStatus } from './speechPlayback'
import {
  decodeBase64Pcm16ToFloat32,
  encodeFloat32ToBase64Pcm16,
  GaplessPcmPlayer,
} from './liveAudioBridge'
import {
  getLiveVoiceRuntimeSnapshot,
  interruptGlobalLiveVoiceCall,
  resetGlobalLiveVoiceForTesting,
  startGlobalLiveVoiceCall,
  useLiveVoiceSnapshot,
} from './liveVoiceController'
import {
  __resetLiveVoiceIslandPositionForTests,
  LiveVoiceComposerAttachment,
  LiveVoiceFloatingIsland,
} from './LiveVoiceCallSurface'
import { LiveVoiceTranscriptCard } from './LiveVoiceTranscriptCard'
import {
  __resetLiveVoiceRecordingPlaybackForTests,
  acknowledgeSavedCallRecording,
  ensureCallRecordingLoaded,
  getCachedCallRecordingMeta,
  probeCallRecordingMetadata,
  registerFreshCallRecording,
  retainCallRecordingAudio,
} from './liveVoiceRecordingPlayback'
import { __resetLiveVoiceTranscriptPreferencesForTests } from './liveVoiceTranscriptPreferences'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { ComposerTemplate } from '@/frontends/default/templates/ComposerTemplate'
import { SessionActivityIndicator } from '@/frontends/default/shell/SessionActivityIndicator'
import { initialState, useWorkbenchStore } from '@/store'
import { LIVE_VOICE_CALL_TURN_METADATA_KEY, type LiveVoiceEventDto } from '@shared/contracts/modalityRouting'

describe('voice UI utilities & non-blocking Live Voice surfaces', () => {
  it('keeps the new local recording when earlier Host reads finish and can retry a missing audio read', async () => {
    const load = vi.fn()
    let url = 0
    const revoke = vi.fn()
    vi.stubGlobal('workbench', { loadLiveVoiceRecording: load })
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:recording-' + ++url, revokeObjectURL: revoke })
    try {
      let finishMeta!: (value: { ok: boolean; found: boolean }) => void
      let finishAudio!: (value: { ok: boolean; found: boolean; audioBase64: string }) => void
      load.mockReturnValueOnce(new Promise(resolve => { finishMeta = resolve }))
        .mockReturnValueOnce(new Promise(resolve => { finishAudio = resolve }))
      const probe = probeCallRecordingMetadata('s', 'call')
      const reading = ensureCallRecordingLoaded('s', 'call')
      const record = () => registerFreshCallRecording({ sessionId: 's', callId: 'call', blob: new Blob(['original']), mimeType: 'audio/webm', durationMs: 20, recordingScope: 'both', spans: [] })
      record()
      finishMeta({ ok: true, found: false })
      finishAudio({ ok: true, found: true, audioBase64: 'YWJj' })
      expect((await probe).found).toBe(true)
      expect((await reading)?.objectUrl).toBe('blob:recording-1')
      const stop = retainCallRecordingAudio('s', 'call')
      record()
      expect(revoke).not.toHaveBeenCalled()
      stop()
      expect(revoke).toHaveBeenCalledWith('blob:recording-1')
      load.mockResolvedValueOnce({ ok: true, found: false })
      expect(await ensureCallRecordingLoaded('s', 'other')).toBeNull()
      load.mockResolvedValueOnce({ ok: true, found: true, audioBase64: 'YWJj' })
      expect((await ensureCallRecordingLoaded('s', 'other'))?.objectUrl).toBe('blob:recording-3')
    } finally {
      __resetLiveVoiceRecordingPlaybackForTests()
      vi.unstubAllGlobals()
    }
  })
  it('releases evicted saved audio and keeps an unacknowledged recording playable', async () => {
    let sequence = 0
    const makeUrl = () => 'blob:' + ++sequence
    const revoke = vi.fn()
    const oldCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const oldRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    Object.defineProperties(URL, { createObjectURL: { configurable: true, value: makeUrl }, revokeObjectURL: { configurable: true, value: revoke } })
    const releasePlaying = retainCallRecordingAudio('voice', '2')
    try {
      for (let index = 0; index < 20; index++) {
        const blob = new Blob(['audio-' + index])
        registerFreshCallRecording({ sessionId: 'voice', callId: String(index), blob, mimeType: 'audio/webm', durationMs: 10, recordingScope: 'both', spans: [] })
        if (index !== 0) acknowledgeSavedCallRecording('voice', String(index), blob)
      }
      expect(getCachedCallRecordingMeta('voice', '1')).toBeNull()
      expect((await ensureCallRecordingLoaded('voice', '2'))?.objectUrl).toBe('blob:3')
      expect(getCachedCallRecordingMeta('voice', '0')?.hasAudio).toBe(true)
      expect((await ensureCallRecordingLoaded('voice', '0'))?.objectUrl).toBeTruthy()
      expect(revoke).toHaveBeenCalledTimes(5)
    } finally {
      releasePlaying()
      __resetLiveVoiceRecordingPlaybackForTests()
      if (oldCreate) Object.defineProperty(URL, 'createObjectURL', oldCreate); else Reflect.deleteProperty(URL, 'createObjectURL')
      if (oldRevoke) Object.defineProperty(URL, 'revokeObjectURL', oldRevoke); else Reflect.deleteProperty(URL, 'revokeObjectURL')
    }
  })
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    stopActiveReplySpeech()
    __resetLiveVoiceRecordingPlaybackForTests()
    __resetLiveVoiceTranscriptPreferencesForTests()
    __resetLiveVoiceIslandPositionForTests()
    await resetGlobalLiveVoiceForTesting()
  })

  afterEach(async () => {
    stopActiveReplySpeech()
    __resetLiveVoiceRecordingPlaybackForTests()
    __resetLiveVoiceTranscriptPreferencesForTests()
    __resetLiveVoiceIslandPositionForTests()
    await resetGlobalLiveVoiceForTesting()
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
  })

  it('shows a dedicated secretary stage, minimizes it and links channel errors to voice settings', async () => {
    const holder=document.createElement('div'), root=createRoot(holder)
    vi.stubGlobal('workbench',{startLiveVoiceCall:vi.fn(async()=>({ok:false,reasonCode:'live_voice_no_channel_configured'}))})
    function Route() {const route=useLocation();return createElement('output',{},route.pathname+route.search)}
    try {
      await act(async()=>root.render(createElement(MemoryRouter,{},createElement(LiveVoiceFloatingIsland,{visibleSessionIds:[],aboveComposer:false,secretaryPage:true,onJumpToSession:vi.fn()}),createElement(Route))))
      await act(async()=>startGlobalLiveVoiceCall({sessionId:'chief',secretary:{name:'阿青',avatar:'data:image/svg+xml;base64,PHN2Zy8+'}}))
      expect(holder.querySelector('[data-call-stage]')?.textContent).toContain('请先配置并启用实时语音渠道。')
      expect(holder.querySelector('[data-video-slot]')).not.toBeNull()
      await act(async()=>holder.querySelector<HTMLButtonElement>('[aria-label="最小化"]')!.click())
      const orb=holder.querySelector<HTMLElement>('[data-mini=true]')!
      expect(orb.querySelector('img')?.src).toMatch(/^data:image\/svg\+xml;base64,/u)
      expect(orb.textContent).toBe('')
      Object.defineProperty(orb,'setPointerCapture',{value:vi.fn()})
      const pointer=(type:string,x:number,y:number)=>{
        const event=new MouseEvent(type,{bubbles:true,clientX:x,clientY:y,button:0})
        Object.defineProperty(event,'pointerId',{value:7})
        orb.dispatchEvent(event)
      }
      await act(async()=>{pointer('pointerdown',4,4);pointer('pointermove',44,34)})
      expect(document.documentElement.dataset.callDrag).toBe('true')
      expect(orb.style.left).toBe('40px')
      await act(async()=>pointer('pointerup',44,34))
      expect(document.documentElement.dataset.callDrag).toBeUndefined()
      expect(orb.dataset.mini).toBe('true')
      await act(async()=>holder.querySelector<HTMLButtonElement>('[aria-label="展开通话"]')!.click())
      await act(async()=>[...holder.querySelectorAll('button')].find(button=>button.textContent==='前往语音设置')!.click())
      expect(holder.querySelector('output')?.textContent).toBe('/settings?section=voice')

      vi.stubGlobal('workbench',{startLiveVoiceCall:vi.fn(async()=>({ok:false,reasonCode:'live_transcription_unavailable',error:'OpenAI 通话需要自动使用 gpt-transcribe 转写'}))})
      await act(async()=>startGlobalLiveVoiceCall({sessionId:'chief',secretary:{name:'阿青',avatar:'data:image/svg+xml;base64,PHN2Zy8+'}}))
      await act(async()=>[...holder.querySelectorAll('button')].find(button=>button.textContent==='管理模型与渠道')!.click())
      expect(holder.querySelector('output')?.textContent).toBe('/agent?section=models')
    } finally {await act(async()=>root.unmount())}
  })
  it('plays the two-frequency dial tone and cancels all scheduled sound on answer',async()=>{
    const {playSecretaryTone}=await import('./secretaryCallTones')
    const frequencies:{value:number}[]=[]
    const close=vi.fn(async()=>{}),gain={gain:{setValueAtTime:vi.fn(),exponentialRampToValueAtTime:vi.fn()},connect:vi.fn()}
    const original=globalThis.AudioContext
    try {
      vi.stubGlobal('AudioContext',class {
        currentTime=0
        close=close
        async resume(){}
        createGain(){return gain}
        createOscillator(){const frequency={value:0};frequencies.push(frequency);return {frequency,start:vi.fn(),stop:vi.fn(),connect:()=>gain}}
      })
      playSecretaryTone('ringtone',{preset:'mute'},true)()
      const stop=playSecretaryTone('ringback',{preset:'classic'},true)
      await Promise.resolve()
      expect(frequencies.map(value=>value.value)).toEqual([440,480])
      stop();stop()
      expect(close).toHaveBeenCalledOnce()
    } finally {vi.stubGlobal('AudioContext',original)}
  })
  it('resamples mono float32 audio and encodes 16-bit PCM RIFF WAV', () => {
    const input = new Float32Array(4800)
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((i / 48_000) * 440 * Math.PI * 2) * 0.5
    }
    const resampled = resampleFloat32Mono(input, 48_000, 16_000)
    expect(resampled.length).toBe(1600)

    const wav = encodeMonoWav16(resampled, 16_000)
    expect(wav.byteLength).toBe(44 + 1600 * 2)
    const header = String.fromCharCode(...wav.subarray(0, 4))
    const wave = String.fromCharCode(...wav.subarray(8, 12))
    expect(header).toBe('RIFF')
    expect(wave).toBe('WAVE')
    const view = new DataView(wav.buffer)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint16(34, true)).toBe(16)
  })

  it('toggles reply speech synthesis, plays WAV audio, and stops cleanly on second click', async () => {
    const wavBytes = encodeMonoWav16(new Float32Array(800), 24_000)
    let binary = ''
    for (let i = 0; i < wavBytes.length; i += 1) binary += String.fromCharCode(wavBytes[i]!)
    const audioBase64 = btoa(binary)

    const synthesizeSpeech = vi.fn().mockResolvedValue({
      ok: true,
      audioBase64,
      mimeType: 'audio/wav',
      provider: 'google',
      channelId: 'google-vertex',
      model: 'gemini-3.8-flash-tts',
      voice: 'Kore',
    })
    const pauseSpy = vi.fn()
    const playSpy = vi.fn().mockResolvedValue(undefined)

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:hbs-tts-test'),
      revokeObjectURL: vi.fn(),
    })
    vi.stubGlobal(
      'Audio',
      class MockAudio {
        src: string
        onended: (() => void) | null = null
        onerror: (() => void) | null = null
        constructor(src: string) {
          this.src = src
        }
        play = playSpy
        pause = pauseSpy
        removeAttribute = vi.fn()
      },
    )

    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      ...((window as unknown as { workbench?: Record<string, unknown> }).workbench ?? {}),
      synthesizeSpeech,
    }

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    function StatusProbe() {
      const status = useReplySpeechStatus('reply-42')
      return createElement('span', { 'data-status': status }, status)
    }

    await act(async () => {
      root.render(createElement(StatusProbe))
    })
    expect(container.textContent).toBe('idle')

    await act(async () => {
      await toggleReplySpeech({ replyId: 'reply-42', text: '测试语音朗读', sessionId: 'sess-1' })
    })
    expect(synthesizeSpeech).toHaveBeenCalledWith({ text: '测试语音朗读', sessionId: 'sess-1' })
    expect(playSpy).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe('playing')

    await act(async () => {
      await toggleReplySpeech({ replyId: 'reply-42', text: '测试语音朗读', sessionId: 'sess-1' })
    })
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe('idle')

    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('encodes/decodes 16-bit PCM base64, tracks output RMS & speaker mute, and flushes GaplessPcmPlayer instantly on barge-in', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 0.99, -0.99])
    const b64 = encodeFloat32ToBase64Pcm16(samples)
    const decoded = decodeBase64Pcm16ToFloat32(b64)
    expect(decoded.length).toBe(samples.length)
    expect(decoded[1]).toBeCloseTo(0.5, 3)
    expect(decoded[2]).toBeCloseTo(-0.5, 3)

    const stoppedSources: number[] = []
    let nextId = 1
    let masterGainValue = 1
    vi.stubGlobal(
      'AudioContext',
      class MockAudioContext {
        state = 'running'
        currentTime = 0
        destination = {}
        resume = vi.fn().mockResolvedValue(undefined)
        close = vi.fn().mockResolvedValue(undefined)
        createGain = vi.fn(() => ({
          gain: {
            get value() {
              return masterGainValue
            },
            set value(v: number) {
              masterGainValue = v
            },
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createBuffer(_channels: number, length: number, sampleRate: number) {
          const channel = new Float32Array(length)
          return {
            duration: length / sampleRate,
            getChannelData: () => channel,
          }
        }
        createBufferSource() {
          const id = nextId++
          return {
            buffer: null as unknown,
            onended: null as (() => void) | null,
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(() => {
              stoppedSources.push(id)
            }),
          }
        }
      },
    )

    const player = new GaplessPcmPlayer()
    player.enqueuePcm16Base64(b64, 24_000)
    player.enqueuePcm16Base64(b64, 24_000)
    expect(player.isPlaying()).toBe(true)
    expect(player.getOutputLevel()).toBeGreaterThan(0)
    expect(player.getRemainingPlaybackMs()).toBeGreaterThan(0)

    player.setMuted(true)
    expect(masterGainValue).toBe(0)
    expect(player.getOutputLevel()).toBe(0)

    player.flush()
    expect(stoppedSources).toEqual([1, 2])
    expect(player.isPlaying()).toBe(false)
    player.dispose()
  })

  it('plays the remote track once, monitors it while muted and releases native playback on detach', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const speaker = {}
    const gateConnect = vi.fn()
    let now = 0.1
    let sample = 0.1
    vi.stubGlobal('AudioContext', class {
      destination = speaker
      get currentTime() { return now }
      createGain = () => ({ gain: { value: 1 }, connect: gateConnect, disconnect: vi.fn() })
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
      createAnalyser = () => ({ getFloatTimeDomainData: (data: Float32Array) => data.fill(sample), disconnect: vi.fn() })
      close = async () => {}
    })
    const player = new GaplessPcmPlayer()
    try {
      const stream = {} as MediaStream
      player.attachRemoteStream(stream)
      expect(play).toHaveBeenCalledOnce()
      const native = play.mock.instances[0] as unknown as HTMLAudioElement
      expect(native.srcObject).toBe(stream)
      expect(native.muted).toBe(false)
      expect(gateConnect).toHaveBeenCalledTimes(1) // Only the PCM master gain connects to the speaker.
      expect(player.getOutputLevel()).toBeCloseTo(0.42)
      expect(player.isPlaying()).toBe(true)
      player.setMuted(true)
      expect(native.muted).toBe(true)
      expect(player.getOutputLevel()).toBe(0)
      player.setMuted(false)
      player.flush()
      expect(native.muted).toBe(true)
      sample = 0
      now = 0.5
      expect(player.getOutputLevel()).toBe(0)
      expect(native.muted).toBe(false)
      player.attachRemoteStream(null)
      expect(pause).toHaveBeenCalledOnce()
      expect(native.srcObject).toBeNull()
      play.mockRejectedValueOnce(new Error('autoplay blocked'))
      player.attachRemoteStream(stream)
      await Promise.resolve()
      expect(gateConnect).toHaveBeenCalledTimes(2)
    } finally { player.dispose() }
  })

  it('drains Live across a late farewell and session.closed, without reopening interrupted speech on user text', async () => {
    vi.useFakeTimers()
    let sample = 0.15
    const clock = Date.now()
    const track = { enabled: true, stop: vi.fn(), label: 'Microphone Array' }
    const getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }))
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getUserMedia, enumerateDevices: vi.fn(async () => []),
    } })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      destination = {}
      get currentTime() { return (Date.now() - clock) / 1000 }
      createGain = node
      createScriptProcessor = node
      createMediaStreamSource = node
      createAnalyser = () => ({ ...node(), getFloatTimeDomainData: (data: Float32Array) => data.fill(sample) })
      close = async () => {}
    })
    const events = { readyState: 'open', send: vi.fn(), onmessage: (_: { data: string }) => {}, close: vi.fn() }
    const deliver = (message: unknown) => events.onmessage({ data: JSON.stringify(message) })
    const setParameters = vi.fn(async () => {})
    const sender = { replaceTrack: vi.fn(async () => {}), setParameters, getParameters: () => ({ encodings: [{ priority: 'low' }] }) }
    vi.stubGlobal('MediaStream', class { getTracks = () => [] })
    vi.stubGlobal('RTCPeerConnection', class {
      ontrack = (_: unknown) => {}
      addTransceiver = () => ({ sender })
      createDataChannel = () => events
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => {
        this.ontrack({ track: { kind: 'audio' } })
        deliver({ type: 'session.started' })
      }
      close = vi.fn()
    })
    const callId = 'live-rtc-drain'
    let emit: (e: LiveVoiceEventDto) => void = () => {}
    const stopLiveVoiceCall = vi.fn(async () => true)
    const media = vi.fn(async () => ({ sdp: 'answer' }))
    vi.stubGlobal('workbench', {
      liveVoiceMedia: media, stopLiveVoiceCall, liveVideoSources: vi.fn(async () => []),
      startLiveVoiceCall: vi.fn(async () => ({ ok: true, callId, provider: 'openai', model: 'gpt-live-1.2', recordingMode: 'transcript_only' })),
      onLiveVoiceEvent: (cb: typeof emit) => { emit = cb; return () => {} },
      interruptLiveVoiceCall: vi.fn(async () => {
        emit({ type: 'rtc_command', callId, command: { type: 'session.instructions.append', event_id: 'interrupt' } })
      }),
    })
    try {
      await startGlobalLiveVoiceCall({ sessionId: 'rtc-drain' })
      expect(getLiveVoiceRuntimeSnapshot().active).toBe(true)
      expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({
        echoCancellation: true, advanced: [{ echoCancellation: 'all' }], noiseSuppression: true, autoGainControl: true,
      }) })
      expect(setParameters).toHaveBeenCalledWith({ encodings: [{ priority: 'high' }] })
      await vi.advanceTimersByTimeAsync(80)
      const audio = play.mock.instances[0] as unknown as HTMLAudioElement
      interruptGlobalLiveVoiceCall()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      deliver({ type: 'error', error: { client_event_id: 'interrupt' } })
      expect(warn).toHaveBeenCalled()
      expect(events.close).not.toHaveBeenCalled()
      for (const text of ['等', '等一', '等一下']) emit({ type: 'transcript', role: 'user', final: false, text, callId })
      expect(getLiveVoiceRuntimeSnapshot().entries).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(80)
      expect(getLiveVoiceRuntimeSnapshot().entries.map(entry => entry.text)).toEqual(['等一下'])
      expect(audio.muted).toBe(true)
      sample = 0
      await vi.advanceTimersByTimeAsync(320)
      expect(audio.muted).toBe(false)
      emit({ type: 'remote_hangup_requested', callId })
      expect(track.enabled).toBe(false)
      expect(track.stop).not.toHaveBeenCalled()
      sample = 0.1
      await vi.advanceTimersByTimeAsync(480)
      expect(events.send).not.toHaveBeenCalledWith('{"type":"session.close"}')
      sample = 0
      await vi.advanceTimersByTimeAsync(500)
      expect(events.send).toHaveBeenCalledWith('{"type":"session.close"}')
      expect(stopLiveVoiceCall).not.toHaveBeenCalled()
      const close = { type: 'session.closed', session: { usage: { input_tokens: 31 } } }
      media.mockRejectedValueOnce(new Error('receipt unavailable'))
      deliver(close)
      expect(media).toHaveBeenCalledWith({ type: 'rtc', callId, event: close })
      sample = 0.08
      await vi.advanceTimersByTimeAsync(320)
      expect(events.close).not.toHaveBeenCalled()
      sample = 0
      await vi.advanceTimersByTimeAsync(600)
      expect(events.close).toHaveBeenCalledOnce()
      expect(track.stop).toHaveBeenCalledOnce()
      expect(stopLiveVoiceCall).toHaveBeenCalledOnce()
    } finally {
      await resetGlobalLiveVoiceForTesting()
      vi.useRealTimers()
    }
  })

  it('only hints at more WebRTC buffering after jitter concealment and releases stats on hangup', async () => {
    vi.useFakeTimers()
    const receiver = { jitterBufferTarget: null as number | null, getStats: vi.fn() }
    const report = (n: number, concealed: number, lost: number) => [{
      type: 'inbound-rtp', kind: 'audio', ssrc: 1, jitterBufferEmittedCount: n * 1000,
      jitterBufferDelay: n * 40, jitter: 0.02, packetsLost: lost, concealedSamples: concealed,
    }]
    receiver.getStats.mockResolvedValueOnce(report(1, 0, 0)).mockResolvedValueOnce(report(2, 10, 1))
      .mockResolvedValueOnce(report(3, 20, 1)).mockResolvedValueOnce(report(4, 20, 1))
    const events = { onmessage: (_: { data: string }) => {}, close: vi.fn() }
    vi.stubGlobal('MediaStream', class { getTracks = () => [] })
    vi.stubGlobal('RTCPeerConnection', class {
      ontrack = (_: unknown) => {}
      addTransceiver = () => ({ sender: { replaceTrack: vi.fn(async () => {}) } })
      createDataChannel = () => events
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => {
        this.ontrack({ track: { kind: 'audio' }, receiver })
        events.onmessage({ data: '{"type":"session.started"}' })
      }
      close = vi.fn()
    })
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: vi.fn(async () => ({ sdp: 'answer' })) })
    const call = new LiveVideoSession({ callId: 'a', provider: 'openai', model: 'gpt-live-1.2',
      changed: vi.fn(), badge: vi.fn(), playback: vi.fn(), failed: vi.fn() })
    try {
      await call.microphone()
      await vi.advanceTimersByTimeAsync(1000)
      expect(receiver.jitterBufferTarget).toBeNull()
      await vi.advanceTimersByTimeAsync(1000)
      expect(receiver.jitterBufferTarget).toBe(60)
      await vi.advanceTimersByTimeAsync(1000)
      expect(receiver.jitterBufferTarget).toBe(50)
      call.close()
      await vi.advanceTimersByTimeAsync(2000)
      expect(receiver.getStats).toHaveBeenCalledTimes(4)
    } finally { call.close(); vi.useRealTimers() }
  })

  it('negotiates a send-only video transceiver, replaces camera tracks and releases late media on hangup', async () => {
    const video = { replaceTrack: vi.fn().mockResolvedValue(undefined) }
    const audio = { replaceTrack: vi.fn().mockResolvedValue(undefined) }
    const events = { readyState: 'open', onmessage: undefined as ((data: { data: string }) => void) | undefined, close: vi.fn() }
    const close = vi.fn()
    const transceiver = vi.fn((kind: string) => ({ sender: kind === 'video' ? video : audio }))
    vi.stubGlobal('RTCPeerConnection', class {
      addTransceiver = transceiver
      createDataChannel = () => events
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => { events.onmessage?.({ data: '{"type":"session.started"}' }) }
      close = close
    })
    const media = vi.fn(async (req: { type: string }) => req.type === 'offer' ? { sdp: 'answer' } : { model: 'gpt-live-1.2' })
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    const track = { stop: vi.fn() }
    const screen = { stop: vi.fn() }
    const getUserMedia = vi.fn(async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }))
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia,
      getDisplayMedia: vi.fn(async () => ({ getVideoTracks: () => [screen], getTracks: () => [screen] })) } })
    const badge = vi.fn()
    const call = new LiveVideoSession({ callId: 'a', provider: 'openai', model: 'gpt-realtime-2.1-mini',
      changed: vi.fn(), badge, playback: vi.fn(), failed: vi.fn() })
    const mic = (label: string, noiseSuppression?: boolean) => ({
      getAudioTracks: () => [{
        label,
        ...(typeof noiseSuppression === 'boolean' ? { getSettings: () => ({ noiseSuppression }) } : {}),
      }],
    }) as unknown as MediaStream
    await call.microphone(mic('麦克风阵列 (UU远程虚拟音频设备)'))
    await call.microphone(mic('麦克风 (HyperX QuadCast)'))
    await call.microphone(mic('Microphone Array (Internal)', true))
    expect(media).not.toHaveBeenCalled()
    await call.microphone(mic('Microphone Array (Internal)'))
    await call.microphone(mic('Headset Microphone'))
    expect(media.mock.calls.slice(0, 2).map(([request]) => request)).toEqual([
      { type: 'microphone', callId: 'a', noiseReduction: 'far_field' },
      { type: 'microphone', callId: 'a', noiseReduction: null },
    ])
    expect(getUserMedia).not.toHaveBeenCalled()
    await call.select({ kind: 'camera', id: 'device', name: 'USB' })
    expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: { deviceId: { exact: 'device' } } })
    expect(transceiver).toHaveBeenCalledWith('video', { direction: 'sendonly' })
    expect(video.replaceTrack).toHaveBeenCalledWith(track)
    expect(badge).toHaveBeenLastCalledWith('gpt-live-1.2')
    await call.select({ kind: 'window', id: 'window:1', name: 'App' })
    expect(track.stop).toHaveBeenCalledOnce()
    await call.select(null)
    expect(video.replaceTrack).toHaveBeenLastCalledWith(null)
    expect(screen.stop).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(media).toHaveBeenCalledWith({ type: 'audio-only', callId: 'a' })
    expect(badge.mock.calls).toEqual([['gpt-live-1.2'], ['gpt-realtime-2.1-mini']])
    call.close()
  })

  it.each(['answer', 'video', 'microphone', 'unplug', 'cancel', 'ack'])('rolls back a failed %s handoff and allows a clean retry', async fault => {
    const trace: string[] = []
    const mic = { label: 'Headset Microphone', enabled: true, readyState: 'live', stop: vi.fn() }
    const camera = { kind: 'camera' as const, id: 'device', name: 'USB' }
    const oldMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const getUserMedia = vi.fn(async () => {
      const track = { stop: vi.fn() }
      return { getVideoTracks: () => [track], getTracks: () => [track] }
    })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
    let retry = false
    let releaseMic!: () => void
    const pendingMic = new Promise<void>(resolve => { releaseMic = resolve })
    vi.stubGlobal('RTCPeerConnection', class {
      events = { onmessage: (_: { data: string }) => {}, close: vi.fn() }
      createDataChannel = () => this.events
      addTransceiver = (kind: string) => ({ sender: {
        replaceTrack: async (track: unknown) => {
          if (!track) return
          const name = kind === 'audio' ? 'microphone' : 'video'
          trace.push(name)
          if (!retry && fault === name) throw new Error('binding failed')
          if (!retry && fault === 'unplug' && kind === 'audio') mic.readyState = 'ended'
          if (!retry && fault === 'cancel' && kind === 'audio') await pendingMic
        },
      } })
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => {
        if (!retry && fault === 'answer') throw new Error('answer failed')
        this.events.onmessage({ data: '{"type":"session.started"}' })
        this.events.onmessage({ data: '{"type":"session.input_transcript.delta","delta":"early"}' })
      }
      close = vi.fn()
    })
    const media = async (request: { type: string; event?: { type: string } }) => {
      trace.push(request.event?.type ?? request.type)
      if (!retry && fault === 'ack' && request.event?.type === 'session.started') throw new Error('lost acknowledgement')
      return request.type === 'offer' ? { sdp: 'answer' } : { model: 'gpt-live-1.2' }
    }
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media })
    const failed = vi.fn()
    const call = new LiveVideoSession({ callId: 'handoff', provider: 'openai', model: 'gpt-realtime-2.1-mini',
      changed: vi.fn(), badge: vi.fn(), playback: vi.fn(), failed })
    try {
      await call.microphone({ getAudioTracks: () => [mic] } as unknown as MediaStream)
      const first = call.select(camera)
      if (fault === 'cancel') {
        await vi.waitFor(() => expect(trace).toContain('microphone'))
        expect(call.sendsAudioViaRtc).toBe(true)
        expect(call.usesRtc).toBe(false)
        await call.select(null)
        await first
      } else await expect(first).rejects.toThrow()
      expect(trace.filter(entry => entry === 'audio-only')).toHaveLength(1)
      expect(trace.includes('session.started')).toBe(fault === 'ack')
      expect(trace).not.toContain('session.input_transcript.delta')
      expect(call.usesRtc).toBe(false)
      expect(call.sendsAudioViaRtc).toBe(false)
      expect(mic.stop).not.toHaveBeenCalled()
      expect(failed).not.toHaveBeenCalled()
      retry = true
      if (fault === 'unplug') {
        await call.microphone({ getAudioTracks: () => [{ ...mic, readyState: 'live' }] } as unknown as MediaStream)
      }
      trace.length = 0
      await call.select(camera)
      releaseMic()
      await Promise.resolve()
      expect(trace).toEqual(['offer', 'video', 'microphone', 'session.started', 'session.input_transcript.delta'])
      expect(call.usesRtc).toBe(true)
    } finally {
      releaseMic()
      call.close()
      if (oldMedia) Object.defineProperty(navigator, 'mediaDevices', oldMedia)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
      vi.unstubAllGlobals()
    }
  })

  it('samples separate low-rate tracks and switches between issued video segments on the transcript card', async () => {
    const { recordSharedVideo } = await import('./liveVideoRecording')
    const sourceTrack = { stop: vi.fn() }
    const sampled = { stop: vi.fn() }
    const captureStream = vi.fn(() => ({ getTracks: () => [sampled] }))
    const old = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'captureStream')
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true, value: captureStream })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1920)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1080)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const options: MediaRecorderOptions[] = []
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported = (type: string) => !type.includes('vp9')
      state = 'recording'
      constructor(_stream: MediaStream, config: MediaRecorderOptions) { options.push(config) }
      start() {}
      ondataavailable?: (event: { data: Blob }) => void
      onstop?: () => void
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['123']) })
        this.onstop?.()
      }
    })
    const saveLiveVideoSegment = vi.fn().mockResolvedValue({ ok: true })
    const videoSegments = [1, 2].map(index => ({ index, sourceKind: index === 1 ? 'screen' : 'camera',
      title: 'Camera', durationMs: 72000, url: 'hbs-media://preview/' + index }))
    vi.stubGlobal('workbench', { saveLiveVideoSegment, loadLiveVoiceRecording: async () => ({ ok: true, found: true, hasAudio: false, videoSegments }) })
    const holder = document.createElement('div')
    const root = createRoot(holder)
    const ids = { sessionId: 'clip', callId: 'video' }
    try {
      for (const [index, kind] of [[1, 'screen'], [2, 'camera']] as const) {
        const finish = recordSharedVideo({ ...ids, mode: 'memory', startedAt: Date.now() }, { kind, id: kind, name: kind },
          { getTracks: () => [sourceTrack] } as unknown as MediaStream, index)
        await Promise.resolve()
        finish()
      }
      await vi.waitFor(() => expect(saveLiveVideoSegment).toHaveBeenCalledTimes(2))
      expect(options).toEqual([450000, 600000].map(videoBitsPerSecond => ({ mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond })))
      expect(captureStream.mock.calls).toEqual([[2], [12]])
      expect(sourceTrack.stop).not.toHaveBeenCalled()
      expect(sampled.stop).toHaveBeenCalledTimes(2)
      await act(async () => root.render(createElement(PrototypeUiProvider, null, createElement(LiveVoiceTranscriptCard, {
        ...ids, callStartedAt: 1, channelBadge: '', messages: [], turns: [],
      }))))
      expect(holder.querySelector('video')).toBeNull()
      await act(async () => holder.querySelector<HTMLButtonElement>('.hbs-voice-video-btn')!.click())
      expect(holder.querySelector('video')?.getAttribute('src')).toBe(videoSegments[0]!.url)
      await act(async () => holder.querySelectorAll<HTMLButtonElement>('.hbs-voice-video-segments button')[1]!.click())
      expect(holder.querySelector('video')?.getAttribute('src')).toBe(videoSegments[1]!.url)
    } finally {
      await act(async () => root.unmount())
      if (old) Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', old)
      else Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream')
      vi.unstubAllGlobals()
    }
  })

  it('waits for delayed desktop video dimensions, caps 4K canvas to 1280px, and stops sampled tracks only after async recorder onstop', async () => {
    const { recordSharedVideo } = await import('./liveVideoRecording')
    let width = 0
    let height = 0
    let createdVideo: HTMLVideoElement | undefined
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options)
      if (tagName === 'video') createdVideo = el as HTMLVideoElement
      return el
    }) as typeof document.createElement)
    const sampled = { stop: vi.fn() }
    const capturedSizes: [number, number][] = []
    const captureStream = vi.fn(function (this: HTMLCanvasElement) {
      capturedSizes.push([this.width, this.height])
      return { getTracks: () => [sampled] }
    })
    const old = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'captureStream')
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true, value: captureStream })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockImplementation(() => height)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    let stoppedBeforeFlush: boolean | undefined
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported = () => true
      state = 'recording'
      start() {}
      ondataavailable?: (event: { data: Blob }) => void
      onstop?: () => void
      stop() {
        this.state = 'inactive'
        queueMicrotask(() => {
          stoppedBeforeFlush = sampled.stop.mock.calls.length > 0
          this.ondataavailable?.({ data: new Blob(['4k-frame']) })
          this.onstop?.()
        })
      }
    })
    const saveLiveVideoSegment = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('workbench', { saveLiveVideoSegment, loadLiveVoiceRecording: async () => ({ ok: true, found: true, hasAudio: false, videoSegments: [] }) })
    try {
      const finish = recordSharedVideo(
        { sessionId: 'clip-4k', callId: 'video-4k', mode: 'memory', startedAt: Date.now() },
        { kind: 'screen', id: 'screen:0:0', name: '主屏幕' },
        { getTracks: () => [] } as unknown as MediaStream,
        1,
      )
      await Promise.resolve()
      expect(capturedSizes).toEqual([])
      width = 3840
      height = 2160
      createdVideo?.onloadedmetadata?.(new Event('loadedmetadata'))
      expect(capturedSizes).toEqual([[1280, 720]])
      finish()
      expect(sampled.stop).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(saveLiveVideoSegment).toHaveBeenCalledTimes(1))
      expect(stoppedBeforeFlush).toBe(false)
      expect(sampled.stop).toHaveBeenCalledTimes(1)
      expect(saveLiveVideoSegment.mock.calls[0]?.[0]?.bytes?.byteLength).toBeGreaterThan(0)
    } finally {
      if (old) Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', old)
      else Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream')
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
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
    const events = { readyState: 'open', onmessage: undefined as ((data: { data: string }) => void) | undefined, close: vi.fn() }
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
    const media = vi.fn(async (req: { type: string }) => req.type === 'offer' ? { sdp: 'answer' } : { model: 'gpt-live-1.2' })
    const controlLiveIsland = vi.fn()
    vi.stubGlobal('workbench', { liveVideoSources: vi.fn(async () => []), liveVoiceMedia: media, controlLiveIsland })
    const mixShare = vi.fn()
    const changed = vi.fn()
    const call = new LiveVideoSession({
      callId: 'rtc-mix', provider: 'openai', model: 'gpt-realtime-2.1',
      mixShare, changed, badge: vi.fn(), playback: vi.fn(), failed: vi.fn(),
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
        expect(media).toHaveBeenCalledWith(expect.objectContaining({ type: 'rtc-audio-stats', micWithoutTranscriptMs: 9700 }))
        events.onmessage?.({ data: JSON.stringify({ type: 'session.input_transcript.delta', delta: '你好' }) })
        await vi.advanceTimersByTimeAsync(5000)
        expect(media.mock.calls.filter(([packet]) => packet.type === 'rtc-audio-stats').at(-1)?.[0]).not.toHaveProperty('micWithoutTranscriptMs')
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
        encodedFps: 30, framesSent: 300, cpuLimited: 0, bandwidthLimited: 1, kbps: 400, encodeMs: 3,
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
    const call = new LiveVideoSession({ callId: 'guides', provider, model: provider === 'openai' ? 'gpt-realtime-2.1' : 'gemini-4-live',
      changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    try {
      if (provider === 'openai') await call.microphone({ getAudioTracks: () => [{ label: 'Mic' }] } as unknown as MediaStream)
      await call.select({ kind: 'screen', id: 'screen:1', name: 'Board' })
      await vi.advanceTimersByTimeAsync(1010)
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

  it.each(['google', 'google-vertex', 'qwen', 'doubao_voice'])('paces %s JPEG video independently of the HD tap, retaining the latest change only', async provider => {
    vi.useFakeTimers()
    const track = { stop: vi.fn() }
    const pendingTrack = { stop: vi.fn() }
    let pixel = 0
    const pushLiveVideoFrameTap = vi.fn()
    const doubao = provider === 'doubao_voice'
    const model = doubao ? 'doubao-seed-realtime-1.0' : provider === 'qwen' ? 'qwen3.8-omni-flash-realtime' : 'gemini-4-live'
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
    const call = new LiveVideoSession({ callId: 'g', provider, model, changed: vi.fn(), playback: vi.fn(), failed: vi.fn(), badge: vi.fn() })
    try {
      await call.select({ kind: 'browser', id: 'a', name: 'Board' })
      await vi.advanceTimersByTimeAsync(1600)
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
      const pending = call.select({ kind: 'camera', id: 'lab', name: 'Lab' })
      await Promise.resolve()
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

  it('renders non-blocking docked card with dual-color breathing glow, transitions to cross-session Dynamic Island, and drains assistant hangup cleanly', async () => {
    let eventListener: ((event: LiveVoiceEventDto) => void) | null = null
    const startLiveVoiceCall = vi.fn().mockResolvedValue({
      ok: true,
      callId: 'live-ui-1',
      provider: 'google',
      channelId: 'google-vertex',
      model: 'gemini-3.8-live',
      voice: 'Kore',
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
    })
    const controlLiveIsland = vi.fn().mockResolvedValue(true)
    const interruptLiveVoiceCall = vi.fn().mockResolvedValue({ ok: true })
    const stopLiveVoiceCall = vi.fn(async () => {
      eventListener?.({ type: 'status', callId: 'live-ui-1', status: 'ended', endedAt: Date.now() })
      return { ok: true }
    })
    const sendLiveVoiceAudio = vi.fn()
    const endLiveVoiceAudioTurn = vi.fn()
    const loadMessagePage = vi.fn().mockResolvedValue({
      messages: [],
      hasMore: false,
      historyRevision: 1,
      firstHistorySequence: null,
    })

    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      ...((window as unknown as { workbench?: Record<string, unknown> }).workbench ?? {}),
      liveVideoSources: vi.fn().mockResolvedValue([{ kind: 'browser', id: 'tab', name: 'Board' }, { kind: 'window', id: 'window:1', name: 'Robot' }]),
      controlLiveIsland,
      liveVoiceMedia: vi.fn().mockResolvedValue({}),
      startLiveVoiceCall,
      interruptLiveVoiceCall,
      stopLiveVoiceCall,
      sendLiveVoiceAudio,
      endLiveVoiceAudioTurn,
      loadMessagePage,
      onLiveVoiceEvent: (cb: (event: LiveVoiceEventDto) => void) => {
        eventListener = cb
        return () => {
          eventListener = null
        }
      },
    }

    const mockTrack = { enabled: true, stop: vi.fn() }
    const displayTrack = { stop: vi.fn() }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getDisplayMedia: vi.fn().mockResolvedValue({
          getTracks: () => [displayTrack], getVideoTracks: () => [displayTrack], getAudioTracks: () => [],
        }),
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [mockTrack],
          getAudioTracks: () => [mockTrack],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([
          { deviceId: 'lab', kind: 'videoinput', label: 'USB Camera' },
          { deviceId: 'mic-usb', kind: 'audioinput', label: 'Studio USB Mic' },
          { deviceId: 'spk-headphones', kind: 'audiooutput', label: 'Studio Headphones' },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })

    vi.stubGlobal(
      'AudioContext',
      class MockAudioContext {
        state = 'running'
        currentTime = 0
        sampleRate = 16_000
        destination = {}
        resume = vi.fn().mockResolvedValue(undefined)
        close = vi.fn().mockResolvedValue(undefined)
        setSinkId = vi.fn().mockResolvedValue(undefined)
        createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
        createScriptProcessor = vi.fn(() => ({
          onaudioprocess: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createGain = vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createBuffer(_ch: number, len: number, sr: number) {
          const buf = new Float32Array(len)
          return { duration: len / sr, getChannelData: () => buf }
        }
        createBufferSource() {
          return {
            buffer: null,
            onended: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
          }
        }
      },
    )

    useWorkbenchStore.setState({
      ...initialState,
      connectionStatus: 'connected',
      currentSessionId: 'sess-live-1',
      sessions: [
        { id: 'sess-live-1', title: '语音架构讨论', createdAt: 1, updatedAt: 1, messageCount: 0 },
        { id: 'sess-other-2', title: '另一个编码会话', createdAt: 2, updatedAt: 2, messageCount: 0 },
      ],
    })

    const onJumpToSession = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)

    function Harness({ activeViewSessionId }: { activeViewSessionId: string }) {
      const snap = useLiveVoiceSnapshot()
      return createElement(
        'div',
        { 'data-active-call': String(snap.active) },
        createElement(SessionActivityIndicator, { sessionId: 'sess-live-1' }),
        createElement(
          LiveVoiceComposerAttachment,
          { sessionId: activeViewSessionId, visible: true },
          createElement('div', { 'data-composer-mock': activeViewSessionId }, 'Composer Input Area'),
        ),
        createElement(LiveVoiceFloatingIsland, {
          visibleSessionIds: [activeViewSessionId],
          aboveComposer: true,
          onJumpToSession,
        }),
      )
    }

    await act(async () => {
      root.render(createElement(Harness, { activeViewSessionId: 'sess-live-1' }))
    })

    await act(async () => {
      await startGlobalLiveVoiceCall({
        sessionId: 'sess-live-1',
        workspacePath: 'E:/HongBaoShu',
      })
    })

    expect(startLiveVoiceCall).toHaveBeenCalledWith({
      sessionId: 'sess-live-1',
      workspacePath: 'E:/HongBaoShu',
    })
    // No blocking modal <dialog> or verbose readiness hint; integrated sheet + composer seam glow render cleanly
    expect(container.querySelector('dialog')).toBeNull()
    expect(container.textContent).not.toContain('全双工语音已就绪')
    const shell = container.querySelector<HTMLElement>('.hbs-voice-composer-shell')
    expect(shell).not.toBeNull()
    expect(shell?.dataset.voiceFloor).toBe('user')
    expect(shell?.querySelector('.hbs-live-speaker-title')?.textContent).toBe('正在聆听…')
    expect(shell?.querySelector('.hbs-voice-composer-slot .hbs-voice-ambient-glow')).not.toBeNull()
    expect(shell?.querySelector('.hbs-live-dock-seam-clip')).not.toBeNull()
    const sharedAudio = container.querySelector<HTMLButtonElement>('[aria-label="画面伴音"]')!
    expect(sharedAudio.previousElementSibling?.getAttribute('aria-label')).toBe('扬声器静音')
    expect(sharedAudio.nextElementSibling?.getAttribute('aria-label')).toBe('音频设备')
    expect(sharedAudio.disabled).toBe(true)
    expect(sharedAudio.dataset.hbsTooltip).toContain('共享屏幕、窗口或标签页')
    sharedAudio.click()
    expect(controlLiveIsland).not.toHaveBeenCalled()
    expect(container.querySelector('.hbs-live-island')).toBeNull()
    expect(container.querySelector('[data-session-activity]')?.getAttribute('data-session-activity')).toBe('voice')

    const camera = { stop: vi.fn() }
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    try {
      const toggle = container.querySelector<HTMLButtonElement>('.hbs-live-video button')!
      expect(container.querySelector('.hbs-live-video-state')).toBeNull()
      await act(async () => toggle.click())
      const menu = container.querySelector('.hbs-live-video-options')!
      expect(menu.textContent).toContain('USB Camera')
      expect(menu.textContent).toContain('Board')
      expect(menu.textContent).toContain('Robot')
      vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
        getTracks: () => [camera], getVideoTracks: () => [camera],
      } as unknown as MediaStream)
      await act(async () => menu.querySelectorAll('button')[1]!.click())
      expect(container.querySelector('.hbs-live-video-pip video')).toBeTruthy()
      expect(sharedAudio.disabled).toBe(true)
      const status = container.querySelector<HTMLButtonElement>('[aria-label="画面预览"]')!
      expect(status.getAttribute('aria-pressed')).toBe('true')
      expect(status.dataset.hbsTooltip).toBe('隐藏画面预览')
      expect(toggle.hasAttribute('aria-expanded')).toBe(false)
      await act(async () => status.click())
      expect(container.querySelector('.hbs-live-video-pip')).toBeNull()
      const chevron = container.querySelector<HTMLButtonElement>('.hbs-live-video button[aria-label="选择画面源"]')!
      await act(async () => chevron.click())
      await act(async () => container.querySelector<HTMLButtonElement>('.hbs-live-video-options button')!.click())
      expect(camera.stop).toHaveBeenCalledOnce()
      expect(container.querySelector('.hbs-live-video-state')).toBeNull()

      const share = async (name: string) => {
        await act(async () => chevron.click())
        const source = Array.from(container.querySelectorAll<HTMLButtonElement>('.hbs-live-video-options button'))
          .find(button => button.textContent?.includes(name))!
        await act(async () => source.click())
      }
      await share('Board')
      expect(sharedAudio.disabled).toBe(true)
      expect(sharedAudio.dataset.hbsTooltip).toBe('此标签页没有可共享的音轨')
      await share('Robot')
      expect(container.querySelectorAll('[aria-label="画面伴音"]')).toHaveLength(1)
      expect(sharedAudio.disabled).toBe(false)
      expect(sharedAudio.getAttribute('aria-pressed')).toBe('false')
      expect(sharedAudio.dataset.hbsTooltip).toBe('开启画面伴音')
      sharedAudio.click()
      expect(controlLiveIsland).toHaveBeenCalledExactlyOnceWith({ type: 'toggle-share-audio', callId: 'live-ui-1' })
      expect(sharedAudio.getAttribute('aria-pressed')).toBe('false')
      await act(async () => toggle.click())
      expect(sharedAudio.disabled).toBe(true)
    } finally { canvas.mockRestore(); play.mockRestore() }

    // Stream user & assistant transcripts; floor shifts from 'user' (cyan-blue) to 'assistant' (warm gold)
    await act(async () => {
      eventListener?.({
        type: 'transcript',
        callId: 'live-ui-1',
        role: 'user',
        text: '今天天气怎么样？',
        final: true,
      })
      eventListener?.({
        type: 'status',
        callId: 'live-ui-1',
        status: 'speaking',
      })
      eventListener?.({
        type: 'transcript',
        callId: 'live-ui-1',
        role: 'assistant',
        text: '正在为你播报实时天气。',
        final: false,
      })
      eventListener?.({
        type: 'turn_sealed',
        callId: 'live-ui-1',
        turnIndex: 0,
        userText: '今天天气怎么样？',
        assistantText: '正在为你播报实时天气。',
      })
    })

    expect(shell?.dataset.voiceFloor).toBe('assistant')
    expect(shell?.querySelector('.hbs-live-speaker-title')?.textContent).toBe('正在回复…')
    expect(container.textContent).toContain('今天天气怎么样？')
    expect(container.textContent).toContain('正在为你播报实时天气。')

    // Controls: mic mute, speaker mute, audio device selector (housing channel detail), barge-in interrupt
    const muteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="麦克风静音"]')!
    const speakerBtn = container.querySelector<HTMLButtonElement>('button[aria-label="扬声器静音"]')!
    const deviceBtn = container.querySelector<HTMLButtonElement>('button[aria-label="音频设备"]')!
    const interruptBtn = container.querySelector<HTMLButtonElement>('button[aria-label="打断播报"]')!
    expect(interruptBtn.textContent).toBe('')
    expect(interruptBtn.disabled).toBe(false)
    expect(interruptBtn.dataset.hbsTooltip).toBe('打断播报')
    expect(container.querySelector('.hbs-live-dock-actions button[title]')).toBeNull()

    await act(async () => {
      muteBtn.click()
      speakerBtn.click()
      deviceBtn.click()
    })
    expect(muteBtn.getAttribute('aria-pressed')).toBe('true')
    expect(speakerBtn.getAttribute('aria-pressed')).toBe('true')
    expect(deviceBtn.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Google Vertex AI Live · gemini-3.8-live · Kore')
    expect(container.textContent).toContain('Studio USB Mic')
    expect(container.textContent).toContain('Studio Headphones')
    expect(endLiveVoiceAudioTurn).toHaveBeenCalledWith({ callId: 'live-ui-1' })

    await act(async () => {
      interruptBtn.click()
    })
    expect(interruptLiveVoiceCall).toHaveBeenCalledWith({ callId: 'live-ui-1' })

    // Phase 2: friendly localized tool chips, remain_silent suppression, and background session delegation badges!
    await act(async () => {
      eventListener?.({
        type: 'tool_call',
        callId: 'live-ui-1',
        callKey: 'tc-silent',
        toolName: 'remain_silent',
        status: 'completed',
      })
    })
    expect(container.querySelector('.hbs-live-tool-chip')).toBeNull()

    await act(async () => {
      eventListener?.({
        type: 'tool_call',
        callId: 'live-ui-1',
        callKey: 'tc-read',
        toolName: 'read_workspace_file',
        status: 'running',
      })
      eventListener?.({
        type: 'delegation_status',
        callId: 'live-ui-1',
        sessionId: 'sess-live-1',
        status: 'working',
      })
    })
    expect(container.querySelector('.hbs-live-tool-chip')?.textContent).toContain('读取文件')
    const workingChip = container.querySelector<HTMLElement>('.hbs-live-delegation-chip')
    expect(workingChip?.textContent).toContain('主会话执行中')
    // Non-urgent interstitial working chip avoids noisy role="status" spam
    expect(workingChip?.getAttribute('role')).toBeNull()

    await act(async () => {
      eventListener?.({
        type: 'delegation_status',
        callId: 'live-ui-1',
        sessionId: 'sess-live-1',
        status: 'waiting_approval',
      })
    })
    expect(container.querySelector('.hbs-live-delegation-chip')?.textContent).toContain('等待审批确认')
    expect(container.querySelector('.hbs-live-delegation-chip')?.getAttribute('role')).toBe('status')

    // Switching to another session ('sess-other-2') keeps call alive and automatically renders compact draggable Dynamic Island!
    await act(async () => {
      root.render(createElement(Harness, { activeViewSessionId: 'sess-other-2' }))
    })
    expect(container.querySelector('.hbs-live-dock-card')).toBeNull()
    const island = container.querySelector<HTMLElement>('.hbs-live-island')
    expect(island).not.toBeNull()
    expect(island?.querySelector('.hbs-live-island__jump .groundcrawl-mark')).not.toBeNull()
    expect(island?.querySelector('.hbs-live-island__orb-dot')?.getAttribute('data-tone')).toBe('attention')
    expect(island?.textContent).toContain('语音架构讨论')
    expect(island?.textContent).toContain('待审批')
    expect(stopLiveVoiceCall).not.toHaveBeenCalled()

    // Dedicated grip button supports keyboard arrow-key repositioning clamped to viewport
    const gripBtn = island!.querySelector<HTMLButtonElement>('.hbs-live-island__grip')!
    expect(gripBtn).not.toBeNull()
    await act(async () => {
      gripBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    expect(island?.dataset.customPos).toBe('true')
    expect(island?.style.left).toMatch(/^\d+px$/u)

    // Clicking jump button on Dynamic Island navigates back to bound session (accessible name preserves visible text)
    const jumpBtn = island!.querySelector<HTMLButtonElement>('.hbs-live-island__jump')!
    expect(jumpBtn.getAttribute('aria-label')).toContain('语音架构讨论')
    expect(jumpBtn.getAttribute('aria-label')).toContain('待审批')
    await act(async () => {
      jumpBtn.click()
    })
    expect(onJumpToSession).toHaveBeenCalledWith('sess-live-1')

    // Assistant calls end_voice_call -> emits remote_hangup_requested -> syncs persisted turns and closes session automatically!
    await act(async () => {
      eventListener?.({
        type: 'remote_hangup_requested',
        callId: 'live-ui-1',
        reason: 'user_goodbye',
      })
    })
    await vi.waitFor(() => {
      expect(stopLiveVoiceCall).toHaveBeenCalledWith({ callId: 'live-ui-1' })
      expect(loadMessagePage).toHaveBeenCalledWith({ sessionId: 'sess-live-1' })
      expect(container.querySelector('.hbs-live-island')).toBeNull()
      expect(container.querySelector('[data-session-activity]')?.getAttribute('data-session-activity')).toBe('idle')
    })

    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('merges Live call and Send into one circular primary button and shows inline waveform strip while recording', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const onLiveCall = vi.fn()
    const onSend = vi.fn()
    const onMicCancel = vi.fn()
    const onMicSend = vi.fn()

    // 1. Empty input: single circular primary button is Live Voice Call (no redundant disabled Send button)
    await act(async () => {
      root.render(
        createElement(ComposerTemplate, {
          values: {
            taOn: true,
            value: '',
            hasContent: false,
            showMic: true,
            micState: 'idle',
            showLiveCall: true,
            notGenerating: true,
            onLiveCall,
            onSend,
          },
        }),
      )
    })
    const liveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="实时语音通话"]')
    expect(liveBtn).not.toBeNull()
    expect(liveBtn?.style.borderRadius).toBe('999px')
    expect(container.querySelector('button[aria-label="发送"]')).toBeNull()

    // 2. Non-empty input: single circular primary button swaps to Send
    await act(async () => {
      root.render(
        createElement(ComposerTemplate, {
          values: {
            taOn: true,
            value: '你好',
            hasContent: true,
            showMic: true,
            micState: 'idle',
            showLiveCall: true,
            notGenerating: true,
            sendBg: 'var(--accent)',
            onLiveCall,
            onSend,
          },
        }),
      )
    })
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')
    expect(sendBtn).not.toBeNull()
    expect(sendBtn?.style.borderRadius).toBe('999px')
    expect(container.querySelector('button[aria-label="实时语音通话"]')).toBeNull()

    // 3. Recording state: inline waveform strip with Cancel, Stop-and-transcribe, and Stop-and-send circular buttons
    await act(async () => {
      root.render(
        createElement(ComposerTemplate, {
          values: {
            taOn: true,
            value: '',
            hasContent: false,
            showMic: true,
            micState: 'recording',
            micLevels: [0.1, 0.5, 0.8, 0.3],
            onMicCancel,
            onMicSend,
          },
        }),
      )
    })
    const cancelBtn = container.querySelector<HTMLButtonElement>('button[aria-label="取消录音"]')
    const finishBtn = container.querySelector<HTMLButtonElement>('button[aria-label="结束录音并识别"]')
    const finishSendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送原始听写"]')
    expect(cancelBtn).not.toBeNull()
    expect(finishBtn).not.toBeNull()
    expect(finishSendBtn).not.toBeNull()

    await act(async () => {
      cancelBtn!.click()
      finishSendBtn!.click()
    })
    expect(onMicCancel).toHaveBeenCalledTimes(1)
    expect(onMicSend).toHaveBeenCalledTimes(1)

    await act(async () => {
      root.render(createElement(ComposerTemplate, {
        values: { taOn: true, value: '', hasContent: false, showMic: true, micState: 'transcribing', onMicCancel, onMicSend },
      }))
    })
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="取消录音"]')?.disabled).toBe(false)
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="结束等待，保留已识别文字"]')?.disabled).toBe(false)
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="发送原始听写"]')?.disabled).toBe(true)

    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('shows a compact call route and marks only confirmed model changes in the expanded history', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const turn = (turnIndex: number, modelId: string, voice = 'marin') => ({
      turnIndex, assistantMessages: [{
        id: `a-${turnIndex}`, role: 'assistant' as const, content: `reply-${turnIndex}`, timestamp: turnIndex,
        ...(modelId && { modelId }),
        meta: modelId ? { [LIVE_VOICE_CALL_TURN_METADATA_KEY]: {
          schemaVersion: 1, callId: 'call-models', turnIndex, callStartedAt: 1,
          channelBadge: `OpenAI Realtime · ${modelId} · ${voice}`,
        } } : {},
      }],
    })
    const audio = 'gpt-realtime-2.1', video = 'gpt-live-1.2'
    const legacy = turn(3, video)
    delete legacy.assistantMessages[0]!.modelId
    const turns = [turn(0, audio), turn(1, audio, 'cedar'), turn(2, ''), legacy, turn(4, video), turn(5, audio)]
    const render = (rows: typeof turns) => act(async () => root.render(createElement(
      PrototypeUiProvider, null, createElement(LiveVoiceTranscriptCard, {
        sessionId: null, callId: 'call-models', callStartedAt: 1,
        messages: rows.flatMap(item => item.assistantMessages), turns: rows,
      }),
    )))
    try {
      await render(turns.slice(0, 3))
      expect(container.querySelector('.hbs-voice-transcript-card__route')).toBeNull()
      await render(turns)
      expect(container.querySelector('.hbs-voice-transcript-card__route')?.textContent)
        .toBe(`通话模型 · ${audio} → ${video} → ${audio}`)
      await act(async () => container.querySelector<HTMLButtonElement>('.hbs-voice-transcript-card__toggle-btn')!.click())
      expect(container.querySelector('.hbs-voice-transcript-card__route')).toBeNull()
      const changes = [...container.querySelectorAll('.hbs-voice-transcript-card__model-switch')]
      expect(changes.map(row => row.textContent)).toEqual([`通话模型已切换到 ${video}`, `通话模型已切换到 ${audio}`])
      expect(changes[0]?.nextElementSibling?.textContent).toContain('reply-3')
      expect(changes[1]?.nextElementSibling?.textContent).toContain('reply-5')
      expect(container.querySelectorAll('.hbs-voice-transcript-card__utterance')).toHaveLength(turns.length)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('renders LiveVoiceTranscriptCard with hidden="until-found" beforematch expansion, full-call speed playback, and per-turn seek / TTS fallback', async () => {
    interface CreatedAudioHandle {
      src: string
      currentTime: number
      playbackRate: number
      play: ReturnType<typeof vi.fn>
      pause: ReturnType<typeof vi.fn>
    }
    const createdAudios: CreatedAudioHandle[] = []

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:hbs-call-rec-1'),
      revokeObjectURL: vi.fn(),
    })
    vi.stubGlobal(
      'Audio',
      class MockCallAudio {
        src: string
        currentTime = 0
        duration = Infinity
        playbackRate = 1
        preservesPitch = true
        preload = 'metadata'
        onended: (() => void) | null = null
        onerror: (() => void) | null = null
        ontimeupdate: (() => void) | null = null
        onloadedmetadata: (() => void) | null = null
        play = vi.fn().mockResolvedValue(undefined)
        pause = vi.fn()
        removeAttribute = vi.fn()
        constructor(src: string) {
          this.src = src
          createdAudios.push(this)
        }
      },
    )

    const synthesizeSpeech = vi.fn().mockResolvedValue({
      ok: true,
      audioBase64: btoa('WAV'),
      mimeType: 'audio/wav',
    })
    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      ...((window as unknown as { workbench?: Record<string, unknown> }).workbench ?? {}),
      synthesizeSpeech,
      loadLiveVoiceRecording: vi.fn().mockResolvedValue({ ok: true, found: false }),
    }

    registerFreshCallRecording({
      sessionId: 'sess-card',
      callId: 'call-card-1',
      blob: new Blob(['fake-opus'], { type: 'audio/webm;codecs=opus' }),
      mimeType: 'audio/webm;codecs=opus',
      durationMs: 37_000,
      recordingScope: 'both',
      spans: [
        { role: 'user', turnIndex: 0, startMs: 500, endMs: 2_300, text: '测试一下连接是否正常' },
        { role: 'assistant', turnIndex: 0, startMs: 2_600, endMs: 8_400, text: '连接非常清晰，随时可以开始。' },
      ],
    })

    const messages = [
      { id: 'vu-0', role: 'user' as const, content: '测试一下连接是否正常', timestamp: 1_700_000_000_000, isComplete: true },
      { id: 'va-0', role: 'assistant' as const, content: '连接非常清晰，随时可以开始。', timestamp: 1_700_000_008_000, isComplete: true },
    ]
    const turns = [
      {
        turnIndex: 0,
        userMessage: messages[0],
        assistantMessages: [messages[1]!],
      },
    ]

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        createElement(
          PrototypeUiProvider,
          null,
          createElement(LiveVoiceTranscriptCard, {
            sessionId: 'sess-card',
            callId: 'call-card-1',
            callStartedAt: 1_700_000_000_000,
            channelBadge: 'Google Gemini Live · gemini-3.8-live · Kore',
            messages,
            turns,
          }),
        ),
      )
    })

    expect(container.textContent).toContain('实时语音通话记录')
    expect(container.textContent).toContain('37秒')
    expect(container.textContent).not.toContain('Google Gemini Live · gemini-3.8-live · Kore')
    expect(container.querySelector('.hbs-voice-transcript-card__summary')?.textContent).toContain(
      '测试一下连接是否正常 — 连接非常清晰，随时可以开始。',
    )

    const toggleBtn = container.querySelector<HTMLButtonElement>('.hbs-voice-transcript-card__toggle-btn')!
    // Pure accessible icon button: zero visible text label inside button, accessible name on aria-label
    expect(toggleBtn.getAttribute('aria-label')).toBe('通话记录明细')
    expect(toggleBtn.textContent?.trim()).toBe('')
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
    const panelId = toggleBtn.getAttribute('aria-controls')!
    const panel = document.getElementById(panelId)!
    expect(panel.getAttribute('hidden')).toBe('until-found')

    // Native Find-in-page beforematch event reveals the panel, syncs aria-expanded, and hides redundant summary line
    await act(async () => {
      panel.dispatchEvent(new Event('beforematch'))
    })
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(panel.hasAttribute('hidden')).toBe(false)
    expect(container.querySelector('.hbs-voice-transcript-card__summary')).toBeNull()

    // Persistent "▶ 原声" buttons are removed; rows show decibel waveform bars + compact seconds
    expect(container.textContent).not.toContain('原声')
    const utteranceRows = [...container.querySelectorAll<HTMLDivElement>('.hbs-voice-transcript-card__utterance')]
    expect(utteranceRows).toHaveLength(2)
    const waveTracks = [...container.querySelectorAll<HTMLDivElement>('.hbs-voice-wave-track[role="slider"]')]
    expect(waveTracks).toHaveLength(2)
    const timeBtns = [...container.querySelectorAll<HTMLButtonElement>('.hbs-voice-wave-time-btn')]
    expect(timeBtns.map((b) => b.textContent)).toEqual(['2"', '6"'])

    // Full-call play & playback speed cycling + dynamic active-row waveform tracking
    const fullPlayBtn = container.querySelector<HTMLButtonElement>('.hbs-voice-transcript-card__play-btn')!
    const rateBtn = container.querySelector<HTMLButtonElement>('.hbs-voice-transcript-card__rate-btn')!
    expect(rateBtn.textContent).toBe('1x')
    await act(async () => {
      fullPlayBtn.click()
    })
    expect(createdAudios[0]?.play).toHaveBeenCalledTimes(1)

    // Advancing full-call time into user span [0.5s..2.3s] activates user row waveform & playhead
    await act(async () => {
      createdAudios[0]!.currentTime = 1.5
      ;(createdAudios[0] as unknown as { ontimeupdate?: (() => void) | null }).ontimeupdate?.()
    })
    expect(utteranceRows[0]?.getAttribute('data-playback-state')).toBe('playing')
    expect(utteranceRows[1]?.hasAttribute('data-playback-state')).toBe(false)
    expect(utteranceRows[0]?.querySelector('.hbs-voice-wave-playhead')).not.toBeNull()
    expect(timeBtns[0]?.textContent).toBe('1"')

    // Advancing full-call time into assistant span [2.6s..8.4s] hands off active focus to assistant row
    await act(async () => {
      createdAudios[0]!.currentTime = 4.7
      ;(createdAudios[0] as unknown as { ontimeupdate?: (() => void) | null }).ontimeupdate?.()
    })
    expect(utteranceRows[0]?.hasAttribute('data-playback-state')).toBe(false)
    expect(utteranceRows[1]?.getAttribute('data-playback-state')).toBe('playing')
    expect(timeBtns[1]?.textContent).toBe('2"')

    await act(async () => {
      rateBtn.click()
    })
    expect(rateBtn.textContent).toBe('1.25x')
    expect(createdAudios[0]?.playbackRate).toBe(1.25)

    // Text selection guard: when user selects text inside a row, clicking row does NOT toggle playback
    const assistantTextNode = utteranceRows[1]!.querySelector('.hbs-voice-transcript-card__text')!.firstChild!
    const selectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      anchorNode: assistantTextNode,
      focusNode: assistantTextNode,
      toString: () => '连接非常清晰',
    } as unknown as Selection)
    const callsBeforeSelectionClick = createdAudios[0]!.pause.mock.calls.length
    await act(async () => {
      utteranceRows[1]!.click()
    })
    expect(createdAudios[0]!.pause.mock.calls.length).toBe(callsBeforeSelectionClick)
    selectionSpy.mockRestore()

    // Normal click on user row seeks to exact [startMs, endMs] in single-slice mode; second click pauses mid-slice
    await act(async () => {
      utteranceRows[0]!.click()
    })
    expect(createdAudios[0]?.currentTime).toBeCloseTo(0.5, 2)
    expect(utteranceRows[0]?.getAttribute('data-playback-state')).toBe('playing')
    expect(utteranceRows[1]?.hasAttribute('data-playback-state')).toBe(false)

    await act(async () => {
      createdAudios[0]!.currentTime = 1.6
      ;(createdAudios[0] as unknown as { ontimeupdate?: (() => void) | null }).ontimeupdate?.()
    })
    await act(async () => {
      utteranceRows[0]!.click()
    })
    expect(utteranceRows[0]?.getAttribute('data-playback-state')).toBe('paused')

    // Clicking paused row again resumes from paused offset (1.6s) rather than restarting at 0.5s,
    // without ever invoking Element.scrollIntoView or moving the local transcript scrollTop
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    const turnsScroller = container.querySelector<HTMLDivElement>('.hbs-voice-transcript-card__turns')!
    turnsScroller.scrollTop = 36
    try {
      await act(async () => {
        utteranceRows[0]!.click()
      })
      expect(createdAudios[0]?.currentTime).toBeCloseTo(1.6, 2)
      expect(utteranceRows[0]?.getAttribute('data-playback-state')).toBe('playing')
      expect(turnsScroller.scrollTop).toBe(36)
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }

    // Keyboard scrubbing on assistant waveform slider seeks within [2.6s, 8.4s] without calling TTS
    await act(async () => {
      waveTracks[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(createdAudios[0]?.currentTime).toBeCloseTo(3.6, 2)
    expect(synthesizeSpeech).not.toHaveBeenCalled()

    // Hover wheel on overflowing waveform scroller translates vertical wheel delta into horizontal scrollLeft
    const waveScroller = utteranceRows[1]!.querySelector<HTMLDivElement>('.hbs-voice-wave-scroller')!
    Object.defineProperty(waveScroller, 'scrollWidth', { configurable: true, value: 320 })
    Object.defineProperty(waveScroller, 'clientWidth', { configurable: true, value: 120 })
    waveScroller.scrollLeft = 0
    await act(async () => {
      waveScroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 48, bubbles: true, cancelable: true }))
    })
    expect(waveScroller.scrollLeft).toBe(48)

    // In bubbles mode, toggleReplySpeech also plays the recorded slice first without calling synthesizeSpeech
    await act(async () => {
      await toggleReplySpeech({
        replyId: 'va-0',
        text: '连接非常清晰，随时可以开始。',
        sessionId: 'sess-card',
        liveVoiceTurn: {
          schemaVersion: 1,
          callId: 'call-card-1',
          turnIndex: 0,
        },
      })
    })
    expect(synthesizeSpeech).not.toHaveBeenCalled()

    // Cold-start probe guard: while loadLiveVoiceRecording is still pending, TTS icon button NEVER flashes prematurely!
    let resolveColdProbe!: (val: unknown) => void
    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      ...((window as unknown as { workbench?: Record<string, unknown> }).workbench ?? {}),
      synthesizeSpeech,
      loadLiveVoiceRecording: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveColdProbe = resolve
          }),
      ),
    }
    const coldMessages = [
      { id: 'cold-vu-0', role: 'user' as const, content: '测试一下连接是否正常', timestamp: 1_700_000_000_000, isComplete: true },
      { id: 'cold-va-0', role: 'assistant' as const, content: '连接非常清晰，随时可以开始。', timestamp: 1_700_000_008_000, isComplete: true },
    ]
    const coldTurns = [
      {
        turnIndex: 0,
        userMessage: coldMessages[0],
        assistantMessages: [coldMessages[1]!],
      },
    ]
    const coldContainer = document.createElement('div')
    document.body.append(coldContainer)
    const coldRoot = createRoot(coldContainer)
    await act(async () => {
      coldRoot.render(
        createElement(
          PrototypeUiProvider,
          null,
          createElement(LiveVoiceTranscriptCard, {
            sessionId: 'sess-cold',
            callId: 'call-cold-1',
            callStartedAt: 1_700_000_000_000,
            messages: coldMessages,
            turns: coldTurns,
          }),
        ),
      )
    })
    await act(async () => {
      coldContainer.querySelector<HTMLButtonElement>('.hbs-voice-transcript-card__toggle-btn')!.click()
    })
    expect(coldContainer.querySelectorAll('.hbs-voice-transcript-card__tts-icon-btn')).toHaveLength(0)

    // When probe resolves with no local recording, assistant row gets hover/focus pure-icon TTS fallback (row click never triggers TTS)
    await act(async () => {
      resolveColdProbe({
        ok: true,
        found: false,
      })
    })
    const ttsIconBtn = coldContainer.querySelector<HTMLButtonElement>('.hbs-voice-transcript-card__tts-icon-btn')!
    expect(ttsIconBtn).not.toBeNull()
    expect(ttsIconBtn.textContent?.trim()).toBe('')
    const coldAssistantRow = coldContainer.querySelector<HTMLDivElement>('.hbs-voice-transcript-card__utterance[data-role="assistant"]')!
    await act(async () => {
      coldAssistantRow.click()
    })
    expect(synthesizeSpeech).not.toHaveBeenCalled()
    await act(async () => {
      ttsIconBtn.click()
    })
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1)

    await act(async () => {
      coldRoot.unmount()
      root.unmount()
    })
    coldContainer.remove()
    container.remove()
  })

})
