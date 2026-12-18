// SPDX-License-Identifier: MPL-2.0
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
import type { LiveVoiceEventDto } from '@shared/contracts/modalityRouting'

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
    const interruptLiveVoiceCall = vi.fn().mockResolvedValue({ ok: true })
    const stopLiveVoiceCall = vi.fn().mockResolvedValue({ ok: true })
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
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [mockTrack],
          getAudioTracks: () => [mockTrack],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([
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
    expect(shell?.querySelector('.hbs-voice-composer-slot .hbs-voice-ambient-glow')).not.toBeNull()
    expect(shell?.querySelector('.hbs-live-dock-seam-clip')).not.toBeNull()
    expect(container.querySelector('.hbs-live-island')).toBeNull()
    expect(container.querySelector('[data-session-activity]')?.getAttribute('data-session-activity')).toBe('voice')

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
    expect(container.textContent).toContain('今天天气怎么样？')
    expect(container.textContent).toContain('正在为你播报实时天气。')

    // Controls: mic mute, speaker mute, audio device selector (housing channel detail), barge-in interrupt
    const muteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="麦克风静音"]')!
    const speakerBtn = container.querySelector<HTMLButtonElement>('button[aria-label="扬声器静音"]')!
    const deviceBtn = container.querySelector<HTMLButtonElement>('button[aria-label="音频设备"]')!
    const interruptBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '打断',
    )!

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

  it.each(['hangup', 'failed continuation'])('records Web Audio output + mic mix, truncates barge-in spans, and saves recording on %s', async (termination) => {
    let eventListener: ((event: LiveVoiceEventDto) => void) | null = null
    const saveLiveVoiceRecording = vi.fn().mockResolvedValue({ ok: true, byteLength: 16 })
    const startLiveVoiceCall = vi.fn().mockResolvedValue({
      ok: true,
      callId: 'live-rec-call-1',
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-realtime-2.1',
      voice: 'marin',
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      recordingScope: 'both',
      recordingMode: 'persistent',
    })
    const stopLiveVoiceCall = vi.fn().mockResolvedValue(true)

    let mockCtxNow = 0
    const connectedMicToDest = vi.fn()
    const connectedSourceToDest = vi.fn()
    const fakeDestNode = { stream: { id: 'mixed-stream' }, disconnect: vi.fn() }

    vi.stubGlobal(
      'MediaRecorder',
      class MockMediaRecorder {
        static isTypeSupported = () => true
        mimeType = 'audio/webm;codecs=opus'
        state: 'inactive' | 'recording' = 'inactive'
        ondataavailable: ((ev: { data: Blob }) => void) | null = null
        onstop: (() => void) | null = null
        onerror: (() => void) | null = null
        start = vi.fn(() => {
          this.state = 'recording'
        })
        stop = vi.fn(() => {
          this.state = 'inactive'
          this.ondataavailable?.({ data: new Blob(['recorded-opus-bytes'], { type: this.mimeType }) })
          this.onstop?.()
        })
      },
    )

    vi.stubGlobal(
      'AudioContext',
      class MockRecAudioContext {
        state = 'running'
        sampleRate = 48_000
        get currentTime() {
          return mockCtxNow
        }
        destination = {}
        resume = vi.fn().mockResolvedValue(undefined)
        close = vi.fn().mockResolvedValue(undefined)
        createGain = vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createMediaStreamDestination = vi.fn(() => fakeDestNode)
        createMediaStreamSource = vi.fn(() => ({
          connect: (target: unknown) => {
            if (target === fakeDestNode) connectedMicToDest()
          },
          disconnect: vi.fn(),
        }))
        createScriptProcessor = vi.fn(() => ({
          onaudioprocess: null as unknown,
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createBuffer(_ch: number, length: number, rate: number) {
          return {
            duration: length / rate,
            getChannelData: () => new Float32Array(length),
          }
        }
        createBufferSource() {
          return {
            buffer: null as unknown,
            onended: null as (() => void) | null,
            connect: (target: unknown) => {
              if (target === fakeDestNode) connectedSourceToDest()
            },
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
          }
        }
      },
    )

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ enabled: true, stop: vi.fn() }],
          getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    })

    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      startLiveVoiceCall,
      stopLiveVoiceCall,
      saveLiveVoiceRecording,
      onLiveVoiceEvent: (cb: (ev: LiveVoiceEventDto) => void) => {
        eventListener = cb
        return () => {
          eventListener = null
        }
      },
    }

    await act(async () => {
      await startGlobalLiveVoiceCall({ sessionId: 'sess-rec-1' })
    })
    expect(connectedMicToDest).toHaveBeenCalledTimes(1)

    const oneSecSamples = new Float32Array(24_000).fill(0.25)
    const pcm1s = encodeFloat32ToBase64Pcm16(oneSecSamples)

    // Schedule 2s of AI audio starting around t=0.5s, then barge-in at t=1.2s -> span truncates to 1200ms!
    mockCtxNow = 0.5
    await act(async () => {
      eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000 })
      eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000 })
    })
    expect(connectedSourceToDest).toHaveBeenCalledTimes(2)

    mockCtxNow = 1.2
    await act(async () => {
      eventListener?.({ type: 'interrupted', callId: 'live-rec-call-1' })
      eventListener?.({
        type: 'turn_persisted',
        callId: 'live-rec-call-1',
        sessionId: 'sess-rec-1',
        turnIndex: 0,
        userText: '先停一下',
        assistantText: '好的，我先说到这——',
      })
    })

    mockCtxNow = 1.8
    await act(async () => {
      if (termination === 'hangup') await resetGlobalLiveVoiceForTesting()
      else {
        eventListener?.({ type: 'status', status: 'error', callId: 'live-rec-call-1', endedAt: Date.now(), detail: '续接失败' })
        await vi.waitFor(() => expect(saveLiveVoiceRecording).toHaveBeenCalled())
        expect(stopLiveVoiceCall).not.toHaveBeenCalled()
      }
    })

    expect(saveLiveVoiceRecording).toHaveBeenCalledTimes(1)
    const savedPayload = saveLiveVoiceRecording.mock.calls[0]?.[0] as {
      sessionId: string
      callId: string
      recordingScope: string
      mode: string
      spans: Array<{ role: string; turnIndex: number; startMs: number; endMs: number; peaks?: number[] }>
    }
    expect(savedPayload.sessionId).toBe('sess-rec-1')
    expect(savedPayload.callId).toBe('live-rec-call-1')
    expect(savedPayload.recordingScope).toBe('both')
    expect(savedPayload.mode).toBe('persistent')
    expect(savedPayload.spans).toEqual([
      expect.objectContaining({
        role: 'assistant',
        turnIndex: 0,
        startMs: 510,
        endMs: 1200,
      }),
    ])
    expect(savedPayload.spans[0]?.peaks?.length).toBeGreaterThan(0)
  })
})
