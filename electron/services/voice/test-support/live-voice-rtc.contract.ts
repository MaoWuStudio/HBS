// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockWebSocketHarness, installLiveVoiceCleanup } from './live-voice-harness'
import type { AppConfig } from '../../config/config-store'
import { LiveVoiceSessionManager } from '../live-voice-session-service'

type Packet = Record<string, unknown>
type Answer = (signal: AbortSignal) => Promise<string>

interface RtcProvider {
  provider: string
  model: string
  config: (key: string) => AppConfig
  setup?: () => () => void
  signaling: (answer: Answer, key: string) => typeof fetch
  ready: Packet
  caption: (text: string) => Packet[]
  delegate: (id: string, request: string) => Packet
  receipt: (id: string) => Packet
}

// Only signaling and data-channel packets pass through the main process.
// The renderer owns the actual RTP tracks.
export function defineLiveVoiceRtcContract(protocol: RtcProvider) {
  const { provider, model } = protocol
  const sessionId = 'rtc-contract'
  const key = 'fixture-rtc-key'
  const sdp = 'v=0\r\nm=audio 10'
  const offer = { type: 'offer', sdp: 'v=0\r\nm=audio 9' }
  describe(model + ' RTC', () => {
    installLiveVoiceCleanup()
    let manager: LiveVoiceSessionManager
    beforeEach(() => {
      manager = new LiveVoiceSessionManager()
      const restore = protocol.setup?.()
      return async () => {
        try { await manager.shutdownAll() } finally { restore?.() }
      }
    })

    async function dial(answer: Answer = async () => sdp) {
      const commands: Packet[] = []
      const statuses: string[] = []
      const presentation: boolean[] = []
      const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
      const ws = createMockWebSocketHarness()
      const started = await manager.startSession({ sessionId, provider, model }, {
        configSnapshot: protocol.config(key), readSessionMetadata: () => ({}),
        fetchImpl: protocol.signaling(answer, key), connectWebSocket: ws.connectWebSocket,
        persistTurn: async () => true, sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
        onEvent: event => {
          if (event.type === 'rtc_command') commands.push(event.command)
          if (event.type === 'delegation_status') statuses.push(event.status)
          if (event.type === 'reply_mode') presentation.push(event.screenReplies)
        },
      })
      expect(started).toMatchObject({ ok: true, model, provider })
      expect(ws.sockets).toHaveLength(0)
      const callId = started.callId!
      const receive = async (event: Packet) => {
        const result = await manager.handleMedia({ callId, type: 'rtc', event })
        if (result.command) commands.push(result.command)
      }
      const connect = async (text: string) => {
        await expect(manager.handleMedia({ callId, ...offer })).resolves.toMatchObject({ model, sdp })
        await manager.handleMedia({ callId, ...protocol.ready })
        for (const event of protocol.caption(text)) await receive(event)
      }
      return { callId, delegateTask, commands, receive, connect, statuses, presentation }
    }

    it('correlates a result preceding client admission without reopening or replaying the job', async () => {
      const { callId, receive, delegateTask, connect, commands, statuses } = await dial()
      await connect('整理报告')
      let accept!: () => void
      delegateTask.mockImplementationOnce(() => new Promise(resolve => {
        accept = () => resolve({ ok: true, delivery: 'started', requestId: 'host' })
      }))
      const pending = receive(protocol.delegate('wire', '整理报告'))
      expect(delegateTask).toHaveBeenCalledOnce()
      const complete = () => manager.pushSessionUpdate(sessionId, { callId, kind: 'completed',
        requestId: 'host', summary: '报告已整理', status: 'completed', triggerVoiceResponse: true })
      complete()
      accept()
      await pending
      complete()
      await vi.waitFor(() => expect(commands.some(c => c.delegation_id === 'wire' || c.call_id === 'wire')).toBe(true))
      expect(statuses).toEqual(['completed'])
      if (provider === 'openai') {
        expect(commands.filter(c => JSON.stringify(c).includes('报告已整理'))).toMatchObject([{ delegation_id: 'wire' }])
      }
    })

    if (provider === 'openai') it('keeps playback muted for a partial command and honors a later manual choice', async () => {
      const { callId, receive, connect, presentation, delegateTask } = await dial()
      await connect('')
      const set = (screenReplies: boolean) => manager.handleMedia({ callId, type: 'reply-mode', screenReplies })
      await set(true)
      await receive({ type: 'input_audio_buffer.speech_started' })
      await receive({ type: 'session.input_transcript.delta', delta: '关闭标注回复' })
      await receive({ type: 'input_audio_buffer.speech_stopped' })
      await receive({ type: 'session.input_transcript.delta', delta: '可以吗？' })
      await receive({ type: 'response.done' })
      expect(presentation).toEqual([true])
      await receive({ type: 'input_audio_buffer.speech_started' })
      await receive({ type: 'session.input_transcript.delta', delta: '切换回语音回复' })
      await receive({ type: 'input_audio_buffer.speech_stopped' })
      expect(presentation).toEqual([true])
      await receive({ type: 'response.done' })
      expect(presentation).toEqual([true, false])
      await set(true)
      await receive(protocol.delegate('late', '切换回语音回复'))
      expect(presentation).toEqual([true, false, true])
      expect(delegateTask).not.toHaveBeenCalled()
    })

    if (provider === 'openai') it('rejects malformed client calls instead of executing the caption', async () => {
      const { receive, connect, delegateTask } = await dial()
      await connect('整理报告')
      for (const [index, args] of ['[]', 'null', null, '1', 'false', 42, ['test'], '{'].entries()) {
        await receive({ type: 'session.delegation.created', delegation: { id: String(index), target: 'client', arguments: args } })
      }
      await receive({ type: 'session.delegation.created', delegation: { id: 'unknown', target: 'not_declared' } })
      expect(delegateTask).not.toHaveBeenCalled()
    })

    it('rejects SDP that would forward the provider credential to the renderer', async () => {
      const { callId } = await dial(async () => sdp + '\r\na=' + key)
      await expect(manager.handleMedia({ callId, ...offer })).rejects.toThrow('live_answer_invalid')
    })

    it('cancels pending signaling and rejects a late valid answer after hangup', async () => {
      let reply!: () => void
      const answer = vi.fn((_signal: AbortSignal) => new Promise<string>(resolve => {
        reply = () => resolve(sdp)
      }))
      const { callId } = await dial(answer)
      const pending = manager.handleMedia({ callId, ...offer })
      await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce())
      await expect(manager.handleMedia({ callId, ...offer })).rejects.toThrow('live_offer_in_progress')
      expect(await manager.stopSession(callId)).toBe(true)
      expect(answer.mock.calls[0]![0].aborted).toBe(true)
      reply()
      await expect(pending).rejects.toThrow(/aborted|call_cancelled/iu)
      expect(manager.hasActiveCall()).toBe(false)
    })

    it('deduplicates a pending delegation but accepts the same provider ID on redial', async () => {
      const first = await dial()
      await first.connect('整理第一份报告')
      let finish!: () => void
      first.delegateTask.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ ok: true, delivery: 'started' })
      }))
      const job = protocol.delegate('same-id', '整理第一份报告')
      const pending = first.receive(job)
      await first.receive(job)
      expect(first.delegateTask).toHaveBeenCalledOnce()
      expect(await manager.stopSession(first.callId)).toBe(true)

      const next = await dial()
      expect(next.callId).not.toBe(first.callId)
      await next.connect('整理第二份报告')
      await expect(first.receive(job)).rejects.toThrow('live_video_session_unavailable')
      manager.pushSessionUpdate(sessionId, { callId: first.callId, kind: 'completed',
        summary: '旧通话的报告', status: 'completed', triggerVoiceResponse: true })
      finish()
      await pending
      await next.receive(protocol.delegate('same-id', '整理第二份报告'))
      await vi.waitFor(() => expect(next.commands).toMatchObject([protocol.receipt('same-id')]))
      expect(next.delegateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId, callId: next.callId, request: '整理第二份报告',
      }))
      expect(first.commands).toEqual([])
    })
  })
}
