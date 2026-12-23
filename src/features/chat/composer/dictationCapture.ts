// SPDX-License-Identifier: MPL-2.0
import { joinDictationSegments, type DictationFinishResult, type LiveVoiceEventDto, type VoiceProviderId } from '@shared/contracts/voiceRouting'
import { startWavRecording, type ActiveWavRecording } from '@/features/voice/wavRecorder'
import { getVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'

type Transcript = Extract<LiveVoiceEventDto, { type: 'transcript' }>
type Clip = Awaited<ReturnType<ActiveWavRecording['stop']>>

/** One instance per microphone acquisition. A callback can only dispose its own stream. */
export function startDictationCapture(input: {
  sessionId: string | null
  apiProvider?: string | null | undefined
  workspacePath: string | null
  privateInput: boolean
  onLevel: (rms: number) => void
  onPreview: (text: string) => void
  onStable: (text: string, signal: AbortSignal) => Promise<string | undefined>
  onResult: (result: DictationFinishResult) => void
  onFailure: (error: unknown) => void
}) {
  const acquisition = new AbortController()
  const bridge = window.workbench
  const target = { sessionId: input.sessionId, workspacePath: input.workspacePath,
    ...(input.privateInput ? { privateInput: true } : {}) }
  const speechTarget = { ...target, ...(input.apiProvider && { sessionAgentRoute: { apiProvider: input.apiProvider } }) }
  const prefs = getVoicePersonalPreferences()
  const pending: { pcmBase64: string; sampleRate: number }[] = []
  const segments = new Map<string, Transcript>()
  const corrections = new Map<string, string>()
  let review: { key: string; controller: AbortController } | undefined
  let recording: ActiveWavRecording | undefined
  let callId: string | undefined
  let unsubscribe: (() => void) | undefined
  let sent = false
  let batch = false
  let transcriptionId: string | undefined
  let closed = false
  let disconnected = false
  let stopping = false
  let realtime = false
  let clip: Clip | undefined
  let provider: VoiceProviderId | undefined
  let model: string | undefined

  function cleanup() {
    if (closed) return
    closed = true
    pending.length = 0
    segments.clear()
    corrections.clear()
    review?.controller.abort()
    unsubscribe?.()
    if (callId) void bridge.stopLiveVoiceCall({ callId }).catch(() => {})
    acquisition.abort()
    if (transcriptionId) void bridge.cancelTranscription?.(transcriptionId)
  }
  function fail(error: unknown) {
    if (closed) return
    cleanup()
    input.onFailure(error)
  }
  function save(result: DictationFinishResult) {
    if (!clip?.sampleCount || input.privateInput || !prefs.dictationBufferEnabled
      || !getVoicePersonalPreferences().dictationBufferEnabled || !bridge.saveDictationRecording) return
    const complete = result.status === 'complete' && result.text.trim()
    void bridge.saveDictationRecording({
      ...target, audioBase64: clip.wavBase64, durationMs: clip.durationMs, mimeType: 'audio/wav',
      status: complete ? 'transcribed' : result.reason ? 'failed' : 'saved',
      ...(complete ? { transcript: result.text } : {}),
      ...(result.reason ? { error: result.reason } : {}), provider, model,
    }).catch(() => {})
  }
  function preview(corrected = false) {
    return joinDictationSegments(Array.from(segments, ([id, item]) => {
      const text = corrected ? corrections.get(id) : undefined
      return text ? { ...item, text } : item
    }))
  }
  function finish(result: DictationFinishResult) {
    if (closed) return
    const outcome = result.status === 'unknown' && !result.text.trim() ? { ...result, text: preview() } : result
    cleanup()
    if (outcome.status !== 'cancelled') save(outcome)
    input.onResult(outcome)
  }
  const incomplete = () => finish({ status: 'unknown', text: preview() })
  function push(chunk: (typeof pending)[number]) {
    if (closed || disconnected || batch) return
    if (!callId) {
      pending.push(chunk)
      return
    }
    // Even when transport throws, we cannot rule out an already submitted audio buffer.
    sent = true
    try { bridge.sendLiveVoiceAudio({ callId, ...chunk }) } catch { disconnected = true }
  }
  function receive(event: LiveVoiceEventDto) {
    if (closed || !callId || event.callId !== callId) return
    if (event.type === 'status' && (event.status === 'error' || event.status === 'ended')) {
      disconnected = true
      return
    }
    if (event.type !== 'transcript' || event.role !== 'user') return
    const key = event.itemId ?? 'current'
    const prior = segments.get(key)
    if (prior && (event.revision !== undefined && prior.revision !== undefined && prior.revision >= event.revision
      || prior.final && event.revision === undefined && !event.final)) return
    segments.set(key, event)
    if (prior?.text !== event.text) {
      corrections.delete(key)
      if (review?.key === key) review.controller.abort()
    }
    input.onPreview(preview(true))
    if (stopping || !realtime || !event.final || !event.text.trim() || prior?.final && event.text === prior.text) return
    review?.controller.abort()
    const controller = new AbortController()
    review = { key, controller }
    void input.onStable(event.text, controller.signal).then(text => {
      if (!text || closed || stopping || controller.signal.aborted) return
      corrections.set(key, text)
      input.onPreview(preview(true))
    })
  }
  async function chooseRoute() {
    const settings = await bridge.getModalitySettings?.()
    if (closed) return
    const speech = settings?.voice?.speechToText
    if (!speech?.effectiveStreaming || !bridge.startLiveVoiceCall || !bridge.onLiveVoiceEvent) {
      batch = true
      pending.length = 0
      return
    }
    realtime = !!speech.dictationPolicy?.realtime && speech.dictationPolicy.mode !== 'faithful' && !input.privateInput
    unsubscribe = bridge.onLiveVoiceEvent(receive)
    const started = await bridge.startLiveVoiceCall({ ...speechTarget, mode: 'dictation' })
    if (closed) {
      if (started.callId) void bridge.stopLiveVoiceCall({ callId: started.callId }).catch(() => {})
      return
    }
    if (!started.ok || !started.callId) {
      batch = true
      pending.length = 0
      return
    }
    callId = started.callId
    provider = started.provider === 'openai' || started.provider === 'google' ? started.provider : undefined
    model = started.model
    for (const chunk of pending.splice(0)) push(chunk)
  }

  // Bind the queue before getUserMedia resolves or settings are available.
  const ready = startWavRecording({
    deviceId: prefs.microphoneDeviceId,
    signal: acquisition.signal,
    onLevel: rms => { if (!closed) input.onLevel(rms) },
    onPcm16Chunk: (pcmBase64, sampleRate) => push({ pcmBase64, sampleRate }),
  }).then(active => {
    if (closed) active.cancel()
    else recording = active
  }).catch(fail)
  const route = ready.then(() => !closed ? chooseRoute() : undefined).catch(error => {
    if (sent) disconnected = true
    else fail(error)
  })

  async function stop() {
    if (closed || stopping) return
    stopping = true
    review?.controller.abort()
    if (!recording) return finish({ status: 'cancelled', text: '' })
    const active = recording
    recording = undefined
    clip = await active.stop()
    await route
    if (closed) return
    if (sent) {
      if (!callId || disconnected) return incomplete()
      try { finish(await bridge.finishDictation({ callId })) } catch { incomplete() }
      return
    }
    if (!batch || clip.sampleCount < 1600) {
      finish({ status: 'complete', text: '' })
      return
    }
    transcriptionId = crypto.randomUUID()
    const result = await bridge.transcribeSpeech({
      ...speechTarget, transcriptionId,
      audioBase64: clip.wavBase64, mimeType: 'audio/wav', fileName: 'dictation.wav',
    }).finally(() => { transcriptionId = undefined })
    provider = result.provider
    model = result.model
    finish(result.ok ? { status: 'complete', text: result.text.trim() }
      : { status: 'unknown', text: '', ...(result.error ? { reason: result.error } : {}) })
  }

  return {
    stop: () => { void stop().catch(error => {
      if (clip) finish({ status: 'unknown', text: '', reason: error instanceof Error ? error.message : String(error) })
      else fail(error)
    }) },
    keepPreview: incomplete,
    cancel: cleanup,
  }
}
