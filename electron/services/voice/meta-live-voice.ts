// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { META_LIVE } from '@shared/providers/capabilities/meta'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import type { LiveVoiceSessionUpdate, PersistLiveVoiceTurnFn } from './live-voice-session-service'
import { formatSessionTaskUpdateMessage, type LiveTaskSpeech, voiceTaskReference } from './live-task-updates'
import { LiveVoiceTransport, isRealtimeDurationLimit } from './live-voice-transport'
import type { LiveDelegationReceipts } from './live-delegation-receipts'
import type { ConfirmReplyMode } from './live-reply-mode'
import type { LivePerceptionCoordinator } from './live-perception-coordinator'
import type { ConnectVoiceWebSocket, VoiceCredentialAttempt } from './runtime-voice-service'
import { isLiveRecord } from './live-wire-utils'

// https://dev.meta.ai/docs/muse-realtime-voice
export async function connectMetaVoice(input: {
  id: string
  signal: AbortSignal
  speech: LiveTaskSpeech
  delegations: LiveDelegationReceipts
  credential: VoiceCredentialAttempt
  connect: ConnectVoiceWebSocket
  setupTimeout: number
  sessionId: string | undefined
  workspacePath: string | undefined
  voice: string
  instructions: string
  readInstructions?: (() => string) | undefined
  screenReplies?: (() => boolean) | undefined
  confirmReplyMode?: ConfirmReplyMode | undefined
  source?: (() => ReturnType<LivePerceptionCoordinator['microphoneSource']>) | undefined
  startupContext: string | undefined
  speakFirst: boolean
  emit: (event: LiveVoiceEventDto) => void
  persist: PersistLiveVoiceTurnFn
  boundary: (callId: string) => void
  cleanup: (callId: string) => void
  canResume: () => boolean
  readCallHistory: ((callId: string) => { role: string; text: string }[]) | undefined
  decode: (value: unknown) => string
  resample: (audio: string, from: number, to: number) => string
  responses: { model: string; webSearch: boolean } | undefined
  delegate: ((callId: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined
}) {
  const { sessionId, emit, voice, credential } = input
  const url = credential.endpoint.realtimeWsUrl
  if (!url || credential.endpoint.protocol !== 'meta_official') throw new Error('需要 Meta Muse 官方语音端点。')
  const callId = input.id
  const socket = new LiveVoiceTransport({ connect: input.connect, url, headers: {}, setupTimeout: input.setupTimeout,
    audioLog: { callId, channel: 'meta_muse' } })
  const callStartedAt = Date.now()
  const rate = 24_000
  const format = { type: 'audio/pcm', rate }
  const turns: { userText: string; assistantText: string; delegated: boolean }[] = []
  const backend = input.responses
  const delegation = backend ? {
    type: 'RESPONSES', responses: {
      model: backend.model, ...(backend.webSearch && { tools: [{ type: 'web_search' }] }),
    },
  } : input.delegate ? { type: 'CLIENT' } : undefined
  let activeDelegation: string | undefined
  const handled = new Set<string>()
  // Multiple utterances can steer the same HBS session task. Its terminal update
  // completes all associated delegations, not the initial "started" receipt.
  const pending = new Map<string, string | undefined>()
  const admittingQueue = new Set<string>()
  let connectedAt = callStartedAt
  let ready = false
  let closed = false
  let speaking = false
  let userSpeaking = false
  let interrupted = false
  let userText = ''
  let assistantText = ''
  let delegated = false
  let micSource: ReturnType<LivePerceptionCoordinator['microphoneSource']> = null
  let finishing: Promise<void> | undefined

  function send(type: string, fields: Record<string, unknown> = {}) {
    if (closed) return
    const pcm = type === 'input_audio_buffer.append' && typeof fields.audio === 'string'
      ? { sampleRate: rate, bytes: Buffer.byteLength(fields.audio, 'base64') } : undefined
    socket.send(JSON.stringify({ event_id: randomUUID(), type, message: { type, ...fields } }), pcm)
  }

  function instruction(text: string) {
    send('conversation.item.create', { item: {
      type: 'instruction', role: 'developer', content: [{ type: 'input_text', text }],
    } })
  }

  function result(id: string, text: string) {
    send('conversation.item.create', { item: {
      type: 'commentary', role: 'delegation_output', delegation_id: id, content: [{ type: 'input_text', text }],
    } })
    pending.delete(id)
  }

  async function delegate(id: string, message: Record<string, unknown>) {
    if (handled.has(id) || !input.delegate) return
    handled.add(id)
    let args = message.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { args = undefined }
    }
    if (message.arguments !== undefined && !isLiveRecord(args)) {
      result(id, '委派参数无效，未执行。')
      return
    }
    const fields = isLiveRecord(args) ? args : message
    const request = (typeof fields.request === 'string' && fields.request.trim()) || userText.trim()
    delegated = !!request
    const delivery = fields.delivery ?? message.delivery
    const connection = socket.connectionSequence
    // Do not let the active task's terminal event settle a queue admission in flight.
    if (delivery === 'queue') admittingQueue.add(id)
    pending.set(id, undefined)
    const linked = input.delegations.beginClient()
    const outcome = request ? await input.delegate(callId, {
      request, delivery, deliverToChat: fields.deliverToChat === true,
      ...(fields.effortHint === 'low' || fields.effortHint === 'default' ? { effortHint: fields.effortHint } : {}),
    }).catch(() => undefined) : undefined
    if (closed || connection !== socket.connectionSequence || !pending.has(id)) {
      linked()
      return
    }
    admittingQueue.delete(id)
    if (outcome?.ok === true && outcome.delivery === 'queued' && typeof outcome.requestId === 'string') {
      pending.set(id, outcome.requestId)
      linked(outcome.requestId)
      return
    }
    linked(outcome?.requestId)
    if (outcome?.ok === true && (outcome.delivery === 'started' || outcome.delivery === 'steered')) {
      if (sessionId && input.delegations.reportsWork(outcome)) emit({ type: 'delegation_status', callId, sessionId, status: 'working' })
      return
    }
    result(id, typeof outcome?.summary === 'string' && outcome.summary.trim() ? outcome.summary
      : request ? '任务未能启动，请检查聊天窗口。' : '未收到语音转写，请用户重说一次。')
    send('response.create')
  }

  function pushSessionUpdate(update: LiveVoiceSessionUpdate) {
    if (closed) return
    const silentMode = input.screenReplies?.() === true
    if (update.kind === 'progress') {
      if (!update.summary.trim()) return
      const speak = !silentMode && input.speech.shouldSpeak(update, !socket.resuming && !speaking && !userSpeaking)
      instruction(speak ? formatSessionTaskUpdateMessage(update) : update.summary)
      if (speak) send('response.create')
      return
    }
    if (backend && update.kind !== 'chat') return
    if (sessionId && update.kind !== 'chat') emit({
      type: 'delegation_status', callId, sessionId, status: update.status, detail: update.summary,
    })
    const terminal = update.kind === 'completed' || update.kind === 'failed' || update.kind === 'cancelled' || update.kind === 'waiting'
      || (update.kind === 'incomplete' && update.status === 'failed')
    if (!update.triggerVoiceResponse && update.kind !== 'chat' && !terminal) return
    let delivered = false
    if (terminal) {
      for (const [id, queuedRequest] of pending) {
        if (admittingQueue.has(id) || queuedRequest && queuedRequest !== update.requestId) continue
        result(id, [voiceTaskReference(update, callId), update.summary.trim() || update.status].filter(Boolean).join('\n'))
        delivered = true
      }
    }
    if (!delivered && update.summary.trim()) {
      instruction(update.summary)
    } else if (!delivered) return
    if (update.triggerVoiceResponse && !silentMode) send('response.create')
  }

  function seal() {
    const turn = { userText: userText.trim(), assistantText: assistantText.trim(), delegated }
    userText = assistantText = ''
    delegated = false
    if (!turn.userText && !turn.assistantText) return
    const turnIndex = turns.push(turn) - 1
    emit({ type: 'turn_sealed', callId, turnIndex, ...turn, ...(!turn.userText && { autonomous: true }) })
  }

  async function persist(endedAt: number, error?: string) {
    if (sessionId) {
      for (const [turnIndex, turn] of turns.entries()) {
        const saved = await input.persist({
          sessionId, userText: turn.userText, assistantText: turn.assistantText, modelId: META_LIVE, providerLabel: 'Meta Muse',
          liveVoiceCallTurn: {
            schemaVersion: 1, callId, callStartedAt, turnIndex, channelBadge: ['Meta Muse', META_LIVE, voice].join(' · '),
            ...(turn.delegated && { delegated: true }), ...(!turn.userText && { syntheticUserPlaceholder: true }),
            ...(!turn.assistantText && { syntheticAssistantPlaceholder: true }),
          },
        }).catch(() => false)
        if (saved) emit({ type: 'turn_persisted', callId, sessionId, turnIndex, ...turn })
      }
    }
    emit({ type: 'status', callId, endedAt, status: error ? 'error' : 'ended', ...(error && { detail: error }) })
  }

  function finish(error?: string) {
    if (!closed) {
      closed = true
      socket.close(1000, 'end_call')
      input.cleanup(callId)
      seal()
      finishing = persist(Date.now(), error)
    }
    return finishing ?? Promise.resolve()
  }

  function continuationHistory() {
    // Reuse the host's bounded, call-scoped checkpoint, never the entire hour of turns.
    try {
      const recent = input.readCallHistory?.(callId)
      if (recent?.length) return recent.flatMap(({ role, text }) =>
        (role === 'assistant' || role === 'user') && text.trim() ? [{ role, text }] : [])
    } catch { /* A private or unavailable history can still continue from the local exchange. */ }
    const latest = turns.at(-1)
    return latest ? [
      { role: 'user', text: latest.userText }, { role: 'assistant', text: latest.assistantText },
    ].filter(item => item.text) : []
  }

  function onEvent(type: string, message: Record<string, unknown>) {
    if (type === 'input_audio_buffer.speech_started') {
      userSpeaking = true
      if (speaking) input.speech.ended()
      // Playback can still be draining after response.done.
      emit({ type: 'interrupted', callId })
      interrupted = true
      speaking = false
      seal()
      micSource = input.source?.() ?? null
      input.boundary(callId)
      emit({ type: 'status', callId, status: 'listening' })
    } else if (type === 'input_audio_buffer.speech_stopped') {
      userSpeaking = false
    } else if (type === 'response.created') {
      userSpeaking = false
      interrupted = false
      speaking = true
    } else if (type === 'response.output_audio.delta' && !interrupted && typeof message.delta === 'string') {
      emit({ type: 'status', callId, status: 'speaking' })
      emit({ type: 'audio_out', callId, pcmBase64: message.delta, sampleRate: rate })
    } else if (type === 'conversation.item.input_audio_transcription.delta' || type === 'conversation.item.input_audio_transcription.completed') {
      const final = type.endsWith('.completed')
      const text = final ? message.transcript : message.delta
      if (typeof text !== 'string') return
      if (!micSource) micSource = input.source?.() ?? null
      userSpeaking = !final && !speaking
      userText = final ? text : userText + text
      if (final && text.trim()) input.confirmReplyMode?.(text, micSource ?? input.source?.())
      emit({ type: 'transcript', callId, role: 'user', text: userText, final })
    } else if (!interrupted && (type === 'response.output_audio_transcript.delta' || type === 'response.output_audio_transcript.done')) {
      const final = type.endsWith('.done')
      const text = final ? message.transcript : message.delta
      if (typeof text !== 'string') return
      assistantText = final ? text : assistantText + text
      emit({ type: 'transcript', callId, role: 'assistant', text: assistantText, final })
    } else if (type === 'response.done' && !interrupted) {
      if (speaking) input.speech.ended()
      speaking = false
      seal()
      emit({ type: 'status', callId, status: 'listening' })
    } else if (type === 'conversation.delegation.created' && typeof message.delegation_id === 'string' && message.delegation_id) {
      if (!backend) {
        void delegate(message.delegation_id, message).catch(() => finish('Meta 语音委派回传失败。'))
      } else if (!handled.has(message.delegation_id)) {
        // Meta owns the result and spoken reply. Never submit a CLIENT output in this mode.
        handled.add(message.delegation_id)
        activeDelegation = message.delegation_id
        delegated = true
        if (sessionId) emit({ type: 'delegation_status', callId, sessionId, status: 'working' })
      }
    } else if (backend && type === 'delegation.response.done' && activeDelegation) {
      if (message.delegation_id !== undefined && message.delegation_id !== activeDelegation) return
      const status = message.status
      if (status === 'completed' && typeof message.output_text !== 'string') return
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'superseded') return
      activeDelegation = undefined
      if (sessionId) emit({ type: 'delegation_status', callId, sessionId, status: status === 'superseded' ? 'cancelled' : status })
    } else if (type === 'error' || type === 'safety_violation') {
      // Event rejection does not end a paid connection. Keep hangup and capture controls live.
      emit({ type: 'status', callId, status: 'listening', detail: type === 'error' ? 'Meta 拒绝了语音事件。' : 'Meta 已拦截本次对话内容。' })
    }
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => fail('Meta 语音连接超时。'), input.setupTimeout)
    const cancel = () => fail('call_cancelled')
    const clearSetup = () => {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', cancel)
    }
    function fail(detail: string) {
      clearSetup()
      if (ready) void finish(detail)
      else {
        closed = true
        socket.close(1000, 'setup_failed')
        reject(new Error(detail))
      }
    }
    if (input.signal.aborted) return cancel()
    input.signal.addEventListener('abort', cancel, { once: true })
    try {
      socket.open({
        opened: () => {
          connectedAt = Date.now()
          try {
            if (socket.resuming && !input.canResume()) return fail('原语音渠道、模型或密钥已变更，通话无法续接。')
            const history = socket.resuming ? continuationHistory() : []
            socket.sendSetup(JSON.stringify({
              model: META_LIVE, authorization: { access_token: credential.apiKey },
              session: {
                instructions: input.readInstructions?.() ?? input.instructions,
                audio: { input: { format, turn_detection: { create_response: true, vad_settings: { type: 'native_vad', endpointing_delay_ms: input.screenReplies?.() ? 400 : 600 } } },
                  output: { format, voice } },
                ...(delegation && { delegation }),
                ...(history.length && { preseeded_history: history }),
              },
            }))
          } catch { fail('Meta 语音握手失败。') }
        },
        message: data => {
          let event: unknown
          try { event = JSON.parse(input.decode(data)) } catch { return }
          if (!isLiveRecord(event) || typeof event.type !== 'string' || !isLiveRecord(event.message)) return
          if (event.message.type !== undefined && event.message.type !== event.type) return
          try {
            if (!ready || socket.resuming) {
              if (event.type === 'error') return fail('Meta 语音握手被拒绝，请检查凭据和会话设置。')
              if (event.type !== 'session.created') return
              clearSetup()
              socket.ready()
              if (ready) emit({ type: 'status', callId, status: 'listening' })
              if (!ready && input.startupContext) instruction(input.startupContext)
              if (!ready && input.speakFirst) send('response.create')
              ready = true
              resolve()
            } else onEvent(event.type, event.message)
          } catch { fail('Meta 语音事件处理失败。') }
        },
        error: () => fail('Meta 语音连接异常。'),
        closed: (code, reason) => {
          if (!ready) return fail('Meta 语音连接在握手时关闭。')
          if (code === 1008 && (isRealtimeDurationLimit(reason) || Date.now() - connectedAt >= 3600_000)) {
            seal()
            userSpeaking = false
            speaking = false
            interrupted = false
            // IDs belong to the expired session. Future task updates use developer context.
            if (activeDelegation && sessionId) emit({ type: 'delegation_status', callId, sessionId, status: 'cancelled' })
            activeDelegation = undefined
            pending.clear()
            admittingQueue.clear()
            handled.clear()
            emit({ type: 'status', callId, status: 'connecting' })
            socket.resume()
          } else void finish(code === 1000 ? undefined : 'Meta 语音连接已关闭（' + code + '）。')
        },
      })
    } catch { fail('无法连接 Meta 语音。') }
  })

  if (closed) throw new Error('Meta 语音连接在启动时关闭。')
  return {
    callId, sessionId, workspacePath: input.workspacePath, dictation: undefined, conversational: true,
    provider: 'meta_muse' as const, channelId: 'meta_muse' as const, model: META_LIVE, voice,
    inputSampleRate: rate, outputSampleRate: rate, socket, emit, pushSessionUpdate,
    applyReplyMode: (enabled: boolean) => {
      if (closed) return
      instruction(
        enabled
          ? 'Reply mode switched to silent on-screen text. Keep replies brief and skip spoken acknowledgements.'
          : 'Reply mode switched to spoken voice replies. Answer naturally and concisely.',
      )
    },
    flushAndClose: () => finish(),
    sendAudioChunk: (audio: string, sampleRate: number) => {
      // A continuation must not replay buffered microphone audio faster than real time.
      if (!closed && !socket.resuming) send('input_audio_buffer.append', {
        audio: sampleRate && sampleRate !== rate ? input.resample(audio, sampleRate, rate) : audio,
      })
    },
    sendAudioStreamEnd: () => { /* Native VAD owns commits. */ },
    interrupt: () => {
      if (speaking) {
        input.speech.ended()
        send('response.cancel')
      }
      interrupted = true
      speaking = false
      emit({ type: 'interrupted', callId })
    },
  }
}
