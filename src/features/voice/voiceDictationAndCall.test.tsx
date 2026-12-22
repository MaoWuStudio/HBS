// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DictationReviewRequest, DictationReviewResult } from '@shared/contracts/dictationReview'
import type { SecretaryHostEvent } from '@shared/extensions/extensionContracts'
import type { SecretaryCall } from '@shared/secretary/secretaryCall'
import { reviewDictation } from './dictationReview'
import { SecretaryIncomingCall } from './SecretaryIncomingCall'

const ports = vi.hoisted(() => ({ start: vi.fn(), hangup: vi.fn(), tts: vi.fn(), select: vi.fn(async () => 'activated') }))
vi.mock('./liveVoiceController', () => ({
  startGlobalLiveVoiceCall: ports.start,
  hangupGlobalLiveVoiceCall: ports.hangup,
  getLiveVoiceRuntimeSnapshot: () => ({ status: 'error', errorReasonCode: 'live_voice_no_channel_configured' }),
}))
vi.mock('./speechPlayback', () => ({ toggleReplySpeech: ports.tts }))

describe('muted live voice transport', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it.each([false, true])('sends only zeroed samples when silenceWhileMuted=%s', async silenceWhileMuted => {
    const { startLivePcmMicStream } = await import('./liveAudioBridge')
    const track = { enabled: true, stop: vi.fn() }
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } })
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } })
    type Samples = { inputBuffer: { getChannelData: () => Float32Array } }
    const processor = { ...node(), onaudioprocess: null as ((event: Samples) => void) | null }
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      sampleRate = 48000
      destination = {}
      createGain = node
      createMediaStreamSource = node
      createScriptProcessor = () => processor
      close = async () => {}
    })
    const onChunk = vi.fn()
    const mic = await startLivePcmMicStream({ targetSampleRate: 24000, silenceWhileMuted, onChunk })
    const capture = () => processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.75) },
    })
    try {
      mic.setMuted(true)
      expect(track.enabled).toBe(false)
      capture()
      if (silenceWhileMuted) expect(onChunk).toHaveBeenCalledWith(Buffer.alloc(2048).toString('base64'), 24000)
      else expect(onChunk).not.toHaveBeenCalled()
      mic.setMuted(false)
      capture()
      expect(onChunk.mock.lastCall?.[0]).not.toBe(Buffer.alloc(2048).toString('base64'))
    } finally { await mic.stop() }
  })
})

describe('dictation review coalescing and cancellation', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  function pendingReview() {
    let resolve!: (value: DictationReviewResult) => void
    const promise = new Promise<DictationReviewResult>(done => { resolve = done })
    return { promise, resolve }
  }

  it('cancels obsolete versions, coalesces duplicates and prioritizes a final over later partials', async () => {
    const first = pendingReview()
    const cancel = vi.fn()
    const calls: DictationReviewRequest[] = []
    vi.stubGlobal('window', {
      workbench: {
        cancelDictationReview: cancel,
        reviewDictation: (input: DictationReviewRequest) => {
          calls.push(input)
          return calls.length === 1 ? first.promise : Promise.resolve({ status: 'reviewed', text: input.text })
        },
      },
    })
    const signal = new AbortController().signal
    const capture = { signal, recordingId: 'mic', sessionId: 'main', phase: 'stable' as const, text: '甲' }
    const a = reviewDictation(capture)
    const duplicate = reviewDictation(capture)
    const obsolete = reviewDictation({ ...capture, text: '乙' })
    const final = reviewDictation({ ...capture, phase: 'final', text: '丙' })
    expect((await reviewDictation(capture)).status).toBe('cancelled')
    expect(calls).toHaveLength(1)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(calls[0]?.requestId)
    first.resolve({ status: 'reviewed', text: '不应显示' })
    expect((await Promise.all([a, duplicate, obsolete])).every(result => result.status === 'cancelled')).toBe(true)
    expect(await final).toEqual({ status: 'reviewed', text: '丙' })
    expect(calls.map(row => row.text)).toEqual(['甲', '丙'])
  })

  it('never cancels a second target or exposes failure diagnostics in the suggestion', async () => {
    const controller = new AbortController()
    const stop = vi.fn()
    const task = pendingReview()
    vi.stubGlobal('window', {
      workbench: {
        cancelDictationReview: stop,
        reviewDictation: (input: DictationReviewRequest) => input.sessionId === 'main' ? task.promise : Promise.reject(new Error('credential')),
      },
    })
    const capture = { signal: controller.signal, recordingId: 'mic', sessionId: 'main', phase: 'final' as const, text: '原文' }
    const a = reviewDictation(capture)
    const b = reviewDictation({ ...capture, sessionId: 'side', signal: new AbortController().signal })
    controller.abort()
    task.resolve({ status: 'reviewed', text: '迟到的结果' })
    expect((await a).status).toBe('cancelled')
    expect(await b).toMatchObject({ text: '原文', status: 'unavailable' })
    expect(JSON.stringify(await b)).not.toContain('credential')
    expect(stop).toHaveBeenCalledTimes(1)
  })
})

describe('SecretaryIncomingCall', () => {
  function Location() { const { pathname, search } = useLocation(); return <output>{pathname + search}</output> }

  it('accepts an incoming invitation, falls back through TTS to native speech and opens the secretary call stage with a replyable voicemail', async () => {
    const holder = document.createElement('div'), root = createRoot(holder)
    const intent = vi.fn(async () => ({ ok: true, value: null }))
    let receive!: (event: SecretaryHostEvent) => void
    const nativeSpeech = vi.fn()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('speechSynthesis', { speak: nativeSpeech })
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(readonly text: string) {} })
    vi.stubGlobal('workbench', {
      extensionsList: async () => ({ ok: true, value: { extensions: [{ enabled: true, packageId: 'hbs.secretary', id: 'installed' }] } }),
      secretaryIntent: intent,
      onSecretaryEvent(listener: typeof receive) { receive = listener; return () => {} },
    })
    const call: SecretaryCall = { id: 'invitation', sessionId: 'chief', name: '阿青', avatar: '青', voice: 'test', openingMessage: '早上好', reason: '行程', sound: false, desktop: false, state: 'ringing' }
    ports.tts.mockImplementation(async ({ onError }) => onError('no channel'))
    try {
      await act(async () => root.render(<MemoryRouter><SecretaryIncomingCall /><Location /></MemoryRouter>))
      await act(async () => receive({ type: 'call', call }))
      expect(holder.textContent).toContain('行程')
      await act(async () => holder.querySelectorAll('button')[1].click())
      expect(intent).toHaveBeenCalledWith({ action: 'accept', id: call.id })
      await act(async () => receive({ type: 'call', call: { ...call, state: 'connected' } }))
      expect(ports.start).toHaveBeenCalledWith({ sessionId: 'chief', voice: 'test', openingMessage: '早上好', secretary: { name: call.name, avatar: call.avatar, invitationId: call.id, voicemail: { reason: call.reason, text: call.openingMessage } } })
      expect(ports.tts).toHaveBeenCalledOnce()
      expect(nativeSpeech).toHaveBeenCalledOnce()
      expect(holder.querySelector('output')?.textContent).toContain('/apps/installed/secretary?thread=chief')
    } finally { await act(async () => root.unmount()); vi.unstubAllGlobals() }
  })
})
