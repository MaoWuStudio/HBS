// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n/I18nProvider'
import type { LiveVoiceRuntimeSnapshot } from './liveVoiceController'
import { publishVoicePersonalPreferences } from './voicePersonalPreferences'

const mocks = vi.hoisted(() => ({
  selectLiveVideoSource: vi.fn(),
  hangup: vi.fn(),
  toggleMic: vi.fn(),
  toggleSpeaker: vi.fn(),
}))

vi.mock('./liveVoiceController', async (original) => ({
  ...await original<typeof import('./liveVoiceController')>(),
  selectLiveVideoSource: (...args: unknown[]) => mocks.selectLiveVideoSource(...args),
  hangupGlobalLiveVoiceCall: (...args: unknown[]) => mocks.hangup(...args),
  toggleLiveVoiceMicMute: (...args: unknown[]) => mocks.toggleMic(...args),
  toggleLiveVoiceSpeakerMute: (...args: unknown[]) => mocks.toggleSpeaker(...args),
}))

import { LiveVideoSelector } from './LiveVideoSelector'
import { SecretaryCallWindow } from './SecretaryCallWindow'

function makeSnapshot(overrides: Partial<LiveVoiceRuntimeSnapshot> = {}): LiveVoiceRuntimeSnapshot {
  return {
    status: 'connected',
    callId: 'call-sec-1',
    sessionId: 'chief',
    provider: 'openai',
    model: 'gpt-live-1.2',
    voice: 'marin',
    muted: false,
    speakerMuted: false,
    micLevel: 0,
    outputLevel: 0,
    elapsedSeconds: 12,
    entries: [],
    errorMessage: null,
    errorReasonCode: null,
    closingByAssistant: false,
    recordingActive: false,
    delegatedTasks: [],
    videoSource: null,
    videoStream: null,
    secretary: { name: '秘书', avatar: '', ringback: 'classic' },
    ...overrides,
  } as LiveVoiceRuntimeSnapshot
}

function previewStream(readyState: MediaStreamTrackState = 'live') {
  return { getVideoTracks: () => [{ readyState }] } as unknown as MediaStream
}

describe('SecretaryCallWindow live video source and desktop handoff', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.selectLiveVideoSource.mockReset().mockResolvedValue(undefined)
    mocks.hangup.mockReset().mockResolvedValue(undefined)
    mocks.toggleMic.mockReset()
    mocks.toggleSpeaker.mockReset()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it.each(['meta_muse', 'qwen', 'xai'] as const)('does not offer or enumerate screen sources during audio-only %s calls', async provider => {
    const liveVideoSources = vi.fn().mockResolvedValue([])
    vi.stubGlobal('workbench', { liveVideoSources })
    await act(async () => root.render(
      <I18nProvider><LiveVideoSelector snapshot={makeSnapshot({ provider, ...(provider !== 'meta_muse' && { videoAvailable: false }) })} autoOpenNonce={1} /></I18nProvider>,
    ))
    expect(liveVideoSources).not.toHaveBeenCalled()
    expect(container.querySelector('button')).toBeNull()
  })

  it('shows live video source controls in footer, renders live stream in stage slot without duplicate PiP, and clears on close', async () => {
    const liveVideoSources = vi.fn().mockResolvedValue([
      { kind: 'browser', id: 'tab-1', name: 'Preview Page' },
    ])
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'videoinput', deviceId: 'cam-usb', label: 'USB Lab Cam' },
        ]),
      },
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      liveVideoSources,
    })

    const renderWindow = (snapshot: LiveVoiceRuntimeSnapshot) => act(async () => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <SecretaryCallWindow snapshot={snapshot} />
          </I18nProvider>
        </MemoryRouter>,
      )
    })

    await renderWindow(makeSnapshot())
    const videoBtn = container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!
    expect(videoBtn).not.toBeNull()
    expect(container.querySelector('[data-video-slot]')?.hasAttribute('hidden')).toBe(true)

    await act(async () => { videoBtn.click() })
    expect(liveVideoSources).toHaveBeenCalledWith({ callId: 'call-sec-1' })
    const options = [...container.querySelectorAll<HTMLButtonElement>('.hbs-live-video-options button')]
    expect(options.map(btn => btn.textContent)).toEqual([
      '关闭画面',
      '摄像头 · USB Lab Cam',
      '当前受控标签页 · Preview Page',
    ])

    await act(async () => { options[1]!.click() })
    expect(mocks.selectLiveVideoSource).toHaveBeenCalledWith({
      kind: 'camera', id: 'cam-usb', name: 'USB Lab Cam',
    })

    const fakeStream = previewStream()
    await renderWindow(makeSnapshot({
      videoSource: { kind: 'camera', id: 'cam-usb', name: 'USB Lab Cam' },
      videoStream: fakeStream,
    }))
    const slot = container.querySelector<HTMLElement>('[data-video-slot]')!
    expect(slot.hasAttribute('hidden')).toBe(false)
    expect(slot.querySelector('video')?.srcObject).toBe(fakeStream)
    expect(container.querySelector('.hbs-live-video-pip')).toBeNull()

    await act(async () => {
      slot.querySelector<HTMLButtonElement>('button[aria-label="关闭画面"]')!.click()
    })
    expect(mocks.selectLiveVideoSource).toHaveBeenLastCalledWith(null)
  })

  it('hands off from the native desktop popup to the in-workbench SecretaryCallWindow with video menu open on desktop video action', async () => {
    let listener: ((event: { type: string; id?: string; action?: string }) => void) | undefined
    const secretaryIntent = vi.fn().mockResolvedValue({ ok: true })
    const liveVideoSources = vi.fn().mockResolvedValue([
      { kind: 'window', id: 'hwnd:0x42', name: 'Sim Window' },
    ])
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { enumerateDevices: vi.fn().mockResolvedValue([]) },
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      secretaryIntent,
      onSecretaryEvent: (cb: typeof listener) => {
        listener = cb
        return () => { listener = undefined }
      },
      liveVideoSources,
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <SecretaryCallWindow snapshot={makeSnapshot({ secretaryAttemptId: 'desk-1' })} />
          </I18nProvider>
        </MemoryRouter>,
      )
    })
    expect(container.querySelector('.secretary-call-window')).toBeNull()
    expect(secretaryIntent).toHaveBeenCalledWith(expect.objectContaining({ action: 'desktop-call', id: 'desk-1' }))

    await act(async () => {
      listener?.({ type: 'desktop-action', id: 'desk-1', action: 'video' })
    })
    expect(secretaryIntent).toHaveBeenCalledWith({ action: 'desktop-call', id: 'desk-1', patch: null })
    expect(container.querySelector('.secretary-call-window')).not.toBeNull()
    expect(liveVideoSources).toHaveBeenCalledWith({ callId: 'call-sec-1' })
    expect(container.querySelector('.hbs-live-video-options')?.textContent).toContain('Sim Window')
  })

  it('supports Plan A one-click primary screen sharing toggle, split chevron menu, default camera fallback, and actionable errors', async () => {
    const primaryScreen = { kind: 'screen' as const, id: 'screen:1:0', name: 'Entire Screen', primary: true }
    const liveVideoSources = vi.fn().mockResolvedValue([
      primaryScreen,
      { kind: 'window', id: 'window:2:0', name: 'Editor' },
    ])
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'videoinput', deviceId: '', label: '' },
        ]),
      },
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      liveVideoSources,
    })

    const renderWindow = (snapshot: LiveVoiceRuntimeSnapshot) => act(async () => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <SecretaryCallWindow snapshot={snapshot} />
          </I18nProvider>
        </MemoryRouter>,
      )
    })

    await renderWindow(makeSnapshot())
    const primaryBtn = container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!
    const chevronBtn = container.querySelector<HTMLButtonElement>('footer button[aria-label="选择画面源"]')!
    expect(chevronBtn).not.toBeNull()

    // 1-click primary button shares primary screen directly without opening the dropdown menu
    await act(async () => { primaryBtn.click() })
    expect(mocks.selectLiveVideoSource).toHaveBeenCalledWith(primaryScreen)
    expect(container.querySelector('.hbs-live-video-options')).toBeNull()

    // Clicking primary button while sharing stops sharing in 1 click
    await renderWindow(makeSnapshot({ videoSource: primaryScreen, videoStream: previewStream() }))
    await act(async () => { container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!.click() })
    expect(mocks.selectLiveVideoSource).toHaveBeenLastCalledWith(null)

    // Clicking split chevron opens full source menu including default camera fallback
    await renderWindow(makeSnapshot())
    await act(async () => { container.querySelector<HTMLButtonElement>('footer button[aria-label="选择画面源"]')!.click() })
    const options = [...container.querySelectorAll<HTMLButtonElement>('.hbs-live-video-options button')]
    expect(options.map(btn => btn.textContent)).toEqual([
      '关闭画面',
      '整个桌面 · Entire Screen',
      '摄像头 · 默认摄像头',
      '桌面窗口 · Editor',
    ])

    // Specific actionable error message surfaced on model unavailability
    mocks.selectLiveVideoSource.mockRejectedValueOnce(new Error('live_video_model_unavailable'))
    await act(async () => { options[1]!.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('未启用支持实时画面的模型')
    })
  })

  it('shows quick-approve consent card when voiceMediaPermissions is available and offers OS privacy recovery on NotAllowedError', async () => {
    publishVoicePersonalPreferences({ videoSharePolicy: 'ask_per_call' })
    const primaryScreen = { kind: 'screen' as const, id: 'screen:1:0', name: 'Entire Screen', primary: true }
    const liveVideoSources = vi.fn().mockResolvedValue([primaryScreen])
    const voiceMediaPermissions = vi.fn().mockResolvedValue({
      platform: 'win32',
      microphone: 'granted',
      camera: 'granted',
      screen: 'granted',
    })
    const setModalitySettings = vi.fn().mockResolvedValue({})
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { enumerateDevices: vi.fn().mockResolvedValue([]) },
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      liveVideoSources,
      voiceMediaPermissions,
      setModalitySettings,
    })

    const renderWindow = (snapshot: LiveVoiceRuntimeSnapshot) => act(async () => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <SecretaryCallWindow snapshot={snapshot} />
          </I18nProvider>
        </MemoryRouter>,
      )
    })

    await renderWindow(makeSnapshot())
    // First click opens quick-approve consent dialog instead of silently capturing
    await act(async () => { container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!.click() })
    const consent = container.querySelector('[role="dialog"][aria-label="实时画面共享授权"]')
    expect(consent?.textContent).toContain('允许共享实时画面？')
    expect(consent?.textContent).toContain('整个桌面 · Entire Screen')
    expect(consent?.textContent).toContain('默认只共享画面。需要分享声音时，请手动开启「画面伴音」。')
    expect(mocks.selectLiveVideoSource).not.toHaveBeenCalled()

    // Quick-approve "允许本次" starts sharing immediately
    const allowOnceBtn = [...consent!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '允许本次')!
    await act(async () => { allowOnceBtn.click() })
    expect(mocks.selectLiveVideoSource).toHaveBeenCalledWith(primaryScreen)

    // Subsequent click in the same call skips re-prompting
    mocks.selectLiveVideoSource.mockClear()
    await act(async () => { container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!.click() })
    expect(mocks.selectLiveVideoSource).toHaveBeenCalledWith(primaryScreen)

    // "始终允许" on a new call persists always_allow policy
    mocks.selectLiveVideoSource.mockClear()
    await renderWindow(makeSnapshot({ callId: 'call-sec-2' }))
    await act(async () => { container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!.click() })
    const allowAlwaysBtn = [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === '始终允许')!
    await act(async () => { allowAlwaysBtn.click() })
    expect(setModalitySettings).toHaveBeenCalledWith({ voice: { live: { videoSharePolicy: 'always_allow' } } })

    // NotAllowedError renders quick recovery buttons to open system privacy settings or retry
    const deniedErr = new Error('Permission denied')
    deniedErr.name = 'NotAllowedError'
    mocks.selectLiveVideoSource.mockRejectedValueOnce(deniedErr)
    await act(async () => { container.querySelector<HTMLButtonElement>('footer button[aria-label="实时画面源"]')!.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('打开系统权限设置')
    })
    const openSettingsBtn = [...container.querySelectorAll<HTMLButtonElement>('[role="alert"] button')].find(b => b.textContent === '打开系统权限设置')!
    await act(async () => { openSettingsBtn.click() })
    expect(voiceMediaPermissions).toHaveBeenLastCalledWith({ action: 'open-system-settings', media: 'screen' })
    publishVoicePersonalPreferences({ videoSharePolicy: 'ask_per_call' })
  })

  it('keeps spoken sharing separate from click policy, handles ambiguous matches and retries a denied activation', async () => {
    const source = { kind: 'screen' as const, id: 'screen:2:0', name: '主显示器', primary: true }
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', liveVideoSources: async () => [source,
      { kind: 'window', id: 'w', name: '编辑器 1' }, { kind: 'browser', id: 't', name: '编辑器 2' }] })
    publishVoicePersonalPreferences({ videoSharePolicy: 'always_allow' })
    const render = (nonce: number, voiceToken?: string, query?: string) => act(async () => {
      const snapshot = makeSnapshot({ voiceVideoRequest: { type: 'request-video', callId: 'call-sec-1',
        ...(voiceToken ? { voiceToken } : {}), request: query ? { action: 'share_window', query } : { action: 'share_screen' } } })
      root.render(<I18nProvider><LiveVideoSelector snapshot={snapshot} autoOpenNonce={nonce} /></I18nProvider>)
    })
    try {
      await render(1)
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('主显示器')
      expect(mocks.selectLiveVideoSource).not.toHaveBeenCalled()
      await act(async () => container.querySelector<HTMLButtonElement>('[data-primary="true"]')!.click())
      expect(mocks.selectLiveVideoSource).toHaveBeenCalledWith(source)
      await render(2, 'ticket')
      expect(mocks.selectLiveVideoSource).toHaveBeenLastCalledWith(source, 'ticket')
      mocks.selectLiveVideoSource.mockRejectedValueOnce(new Error('activation'))
      await render(3, 'expired')
      expect(container.querySelector('[role="dialog"]')).not.toBeNull()
      await render(4, 'other', '编辑器')
      expect(container.querySelector('.hbs-live-video-options')).not.toBeNull()
      expect(mocks.selectLiveVideoSource).toHaveBeenCalledTimes(3)
    } finally { publishVoicePersonalPreferences({ videoSharePolicy: 'ask_per_call' }) }
  })

  it('keeps PiP preview video srcObject stable across high-frequency micLevel and elapsedSeconds re-renders', async () => {
    const fakeStream = previewStream()
    const primaryScreen = { kind: 'screen' as const, id: 'screen:1:0', name: 'Entire Screen', primary: true }
    const controlLiveIsland = vi.fn()
    vi.stubGlobal('workbench', {
      controlLiveIsland,
      getLocalePreference: async () => 'zh-CN',
      liveVideoSources: vi.fn().mockResolvedValue([primaryScreen]),
    })

    const renderSelector = (snapshot: LiveVoiceRuntimeSnapshot) => act(async () => {
      root.render(
        <I18nProvider>
          <LiveVideoSelector snapshot={snapshot} />
        </I18nProvider>,
      )
    })

    await renderSelector(makeSnapshot({ videoSource: primaryScreen, videoStream: fakeStream, shareAudioEnabled: true }))
    expect(container.querySelector('.hbs-live-video-state, .hbs-live-video button[title], [aria-label="实时画面源"][aria-expanded]')).toBeNull()
    const audio = container.querySelector<HTMLButtonElement>('[aria-label="画面伴音"]')!
    expect(audio.getAttribute('aria-pressed')).toBe('true')
    expect(audio.dataset.hbsTooltip).toBe('关闭画面伴音')
    audio.click()
    expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'toggle-share-audio', callId: 'call-sec-1' })
    await renderSelector(makeSnapshot({ videoSource: primaryScreen, videoStream: fakeStream, shareAudioEnabled: false }))
    expect(audio.getAttribute('aria-pressed')).toBe('false')
    expect(audio.dataset.hbsTooltip).toContain('系统伴音（排除本应用）')
    expect(container.querySelector('.hbs-live-video-pip video')).toBeNull()
    const windowSource = { kind: 'window' as const, id: 'window:1', name: 'Editor' }
    await renderSelector(makeSnapshot({ videoSource: windowSource, videoStream: previewStream('ended') }))
    expect(container.querySelector('[aria-label="实时画面源"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.hbs-live-video-pip video')).toBeNull()
    await renderSelector(makeSnapshot({ videoSource: windowSource, videoStream: fakeStream, videoFrameState: 'capturing' }))
    expect(container.querySelector('[aria-label="实时画面源"]')?.getAttribute('aria-description')).toBe('正在等待首帧')
    expect(container.querySelector('.hbs-live-video-pip video')).toBeNull()
    await renderSelector(makeSnapshot({
      videoSource: windowSource,
      videoStream: fakeStream,
      micLevel: 0.1,
      elapsedSeconds: 1,
    }))

    const preview = container.querySelector<HTMLButtonElement>('[aria-label="画面预览"]')!
    expect(preview.textContent).toBe('')
    expect(preview.getAttribute('aria-pressed')).toBe('true')
    const videoEl = container.querySelector<HTMLVideoElement>('.hbs-live-video-pip video')!
    expect(videoEl).not.toBeNull()
    expect(videoEl.srcObject).toBe(fakeStream)

    let currentSrcObject: MediaProvider | null = videoEl.srcObject
    const setSpy = vi.fn((next: MediaProvider | null) => {
      currentSrcObject = next
    })
    Object.defineProperty(videoEl, 'srcObject', {
      configurable: true,
      get: () => currentSrcObject,
      set: setSpy,
    })

    await renderSelector(makeSnapshot({
      videoSource: windowSource,
      videoStream: fakeStream,
      micLevel: 0.65,
      elapsedSeconds: 2,
    }))
    await renderSelector(makeSnapshot({
      videoSource: windowSource,
      videoStream: fakeStream,
      micLevel: 0.92,
      elapsedSeconds: 3,
    }))

    expect(setSpy).not.toHaveBeenCalled()
    expect(videoEl.srcObject).toBe(fakeStream)
  })
})
