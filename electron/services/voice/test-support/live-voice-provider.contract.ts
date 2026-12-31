// SPDX-License-Identifier: MPL-2.0
import { setImmediate as drain } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { LiveVoiceEventDto, LiveVoiceProviderId } from '@shared/contracts/voiceRouting'
import type { AppConfig } from '../../config/config-store'
import { createMockWebSocketHarness, type MockSocketRecord } from './live-voice-harness'
import { LiveVoiceSessionManager } from '../live-voice-session-service'

type Packet = Record<string, unknown>
type Peer = MockSocketRecord
type Invocation = (peer: Peer, id: string, name: string, args: Packet) => void

// Fixtures translate a single event at a time. Timing, duplicates and all
// observable host-side decisions belong to the shared scenarios below.
export interface LiveProviderFixture {
  provider: LiveVoiceProviderId
  channel?: 'google-vertex'
  model: string
  nextModel?: string
  config: () => AppConfig
  inputRate: number
  outputRate: number
  setup: Packet
  opened?: (peer: Peer) => void
  handshake: (peer: Peer, packet: Packet) => void
  microphone: (pcm: string) => Packet
  image: ((jpeg: string) => Packet) | 'rtc' | false
  begin: (peer: Peer, id: string) => void
  final: (peer: Peer, id: string, text: string) => void
  reply?: (peer: Peer, id: string) => void
  done?: (peer: Peer, id: string) => void
  audio: (peer: Peer, id: string, pcm: string) => void
  interrupt: 'cancel' | 'bidi' | 'continuous'
  replyMode?: 'local' | 'reconnect'
  tools: { kind: 'transcript' } | { kind: 'client'; invoke: Invocation; terminal: (id: string, text: string) => Packet }
    | { kind: 'native'; invoke: Invocation; output: (id: string, ok: boolean) => Packet; marks: boolean
        batch?: (peer: Peer, calls: { id: string; name: string; args: Packet }[]) => void }
  resume?: (peer: Peer) => void
}

const sessionId = 'contract-session'
const request = '请在画图的白色画布上画一个蓝色的圆和一个橙色的正方形'
const correction = '第二个正方形改成蓝色'
const delegate = 'delegate_to_session_agent'
const result = '已完成蓝色方形'
const jpeg = '/9j/AA=='

function fixtureCall(f: LiveProviderFixture) {
  const manager = new LiveVoiceSessionManager()
  const events: LiveVoiceEventDto[] = []
  const delegateTask = vi.fn().mockResolvedValueOnce({ ok: true, delivery: 'started', requestId: 'job' })
    .mockResolvedValue({ ok: true, delivery: 'steered', requestId: 'job' })
  const desktopAction = vi.fn().mockResolvedValue({ ok: true, silent: true })
  const persistTurn = vi.fn().mockResolvedValue(true)
  const ws = createMockWebSocketHarness(f.handshake, f.opened)
  onTestFinished(async () => { await manager.shutdownAll() })
  async function open(model = f.model) {
    const configSnapshot = f.config()
    if (model !== f.model) {
      const settings = configSnapshot.providers[f.channel ?? f.provider]!
      settings.modelAllowlistMode = 'explicit'
      settings.modelAllowlist = f.provider === 'openai' ? [model, 'gpt-transcribe'] : [model]
    }
    const started = await manager.startSession({ sessionId, provider: f.provider, model }, {
      configSnapshot, readSessionMetadata: () => ({}), persistTurn,
      connectWebSocket: ws.connectWebSocket, fetchImpl: async () => { throw new Error('Unexpected HTTP request') },
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), desktopAction },
      onEvent: event => events.push(event),
    })
    expect(started).toMatchObject({
      ok: true, provider: f.provider, channelId: f.channel ?? f.provider, model,
      inputSampleRate: f.inputRate, outputSampleRate: f.outputRate,
    })
    const callId = started.callId!
    const peer = ws.sockets.at(-1)!
    if (model === f.model) expect(peer.sent[0]).toMatchObject(f.setup)
    const mic = () => manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(960, 3).toString('base64'), sampleRate: 24000 })
    function begin(id: string) {
      expect(mic()).toBe(true)
      f.begin(peer, id)
    }
    const finish = (target: string) => manager.pushSessionUpdate(sessionId, {
      callId: target, kind: 'completed', status: 'completed', requestId: 'job', summary: result, triggerVoiceResponse: true,
    })
    return { peer, callId, begin, mic, finish }
  }
  return { open, manager, events, delegateTask, desktopAction, persistTurn, sockets: ws.sockets }
}

export function defineLiveVoiceProviderContract(f: LiveProviderFixture) {
  const { tools, resume } = f
  describe((f.channel ?? f.provider) + ' / ' + f.model, () => {
    if (f.nextModel) it('keeps an explicitly enabled future ID through the actual handshake', async () => {
      const { peer } = await fixtureCall(f).open(f.nextModel)
      if (f.provider === 'openai') {
        expect(new URL(peer.url).searchParams.get('model')).toBe(f.nextModel)
        expect(peer.sent[0]).toMatchObject(f.setup)
      } else {
        expect(peer.sent[0]).toMatchObject({ setup: { model: expect.stringContaining('models/' + f.nextModel) } })
      }
    })

    it('negotiates media, transmits the right PCM clock and respects the image transport', async () => {
      const { manager, open, events } = fixtureCall(f)
      const { peer, callId, mic } = await open()
      expect(mic()).toBe(true)
      expect(peer.sent).toContainEqual(expect.objectContaining(f.microphone(Buffer.alloc(f.inputRate / 25, 3).toString('base64'))))
      const share = (data: string) => manager.handleMedia({ type: 'frame', callId, data })
      if (typeof f.image === 'function') {
        await expect(share('not-jpeg')).rejects.toThrow('live_frame_invalid')
        await share(jpeg)
        // Duplex attaches the frame to the block crossing the next audio second.
        manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(2 * f.inputRate).toString('base64'), sampleRate: f.inputRate })
        expect(peer.sent).toContainEqual(expect.objectContaining(f.image(jpeg)))
      } else {
        await expect(share(jpeg)).rejects.toThrow(f.image === 'rtc' ? 'live_event_invalid' : 'live_video_session_unavailable')
        expect(JSON.stringify(peer.sent)).not.toContain(jpeg)
      }
      f.reply?.(peer, 'r')
      f.audio(peer, 'r', 'AQADAA==')
      expect(events.filter(e => e.type === 'audio_out')).toMatchObject([{ callId, pcmBase64: 'AQADAA==', sampleRate: f.outputRate }])
    })

    it('admits once, steers the same task and sends its result only to the originating call', async () => {
      const { open, events, delegateTask, desktopAction } = fixtureCall(f)
      const { peer, callId, begin, finish } = await open()
      for (const [index, text] of [request, correction].entries()) {
        const id = 'input-' + index
        const key = 'tool-' + index
        begin(id)
        const final = () => f.final(peer, id, text)
        if (tools.kind === 'transcript') {
          await drain()
          expect(delegateTask).toHaveBeenCalledTimes(index)
          final()
          final()
        } else {
          // Exercise both legal orderings. Ordinary delegation may start before ASR.
          if (index) final()
          f.reply?.(peer, id)
          const args = { request: text, ...(index && { delivery: 'steer' }) }
          tools.invoke(peer, key, delegate, args)
          tools.invoke(peer, key, delegate, args)
          await drain()
          expect(delegateTask).toHaveBeenCalledTimes(index + 1)
          if (!index) final()
          f.done?.(peer, id)
        }
        await drain()
        expect(delegateTask).toHaveBeenCalledTimes(index + 1)
        expect(delegateTask.mock.calls[index]![0]).toMatchObject({ sessionId, callId, request: text, ...(index && { delivery: 'steer' }) })
        expect(events).toContainEqual(expect.objectContaining({ type: 'transcript', role: 'user', text, final: true }))
      }
      expect(desktopAction).not.toHaveBeenCalled()
      finish('unrelated-call')
      expect(JSON.stringify(peer.sent)).not.toContain(result)
      finish(callId)
      await drain()
      if (tools.kind === 'client') {
        for (const key of ['tool-0', 'tool-1']) expect(peer.sent).toContainEqual(expect.objectContaining(tools.terminal(key, result)))
      } else if (tools.kind === 'native') {
        for (const key of ['tool-0', 'tool-1']) {
          expect(peer.sent.filter(m => expect.objectContaining(tools.output(key, true)).asymmetricMatch(m))).toHaveLength(1)
        }
      }
      if (tools.kind === 'transcript') {
        // This duplex bridge has no input for tool receipts. The call UI owns the result.
        expect(events).toContainEqual(expect.objectContaining({ type: 'delegation_status', callId, status: 'completed', detail: result }))
        expect(JSON.stringify(peer.sent)).not.toContain(result)
      } else expect(peer.sent.some(packet => JSON.stringify(packet).includes(result))).toBe(true)
    })

    it('switches presentation once per change while preserving the call, microphone and task state', async () => {
      const { manager, open, events, delegateTask, sockets } = fixtureCall(f)
      const { peer, callId, mic } = await open()
      const mode = (screenReplies: unknown) => manager.handleMedia({ type: 'reply-mode', callId, screenReplies })
      const before = peer.sent.length
      await expect(mode('true')).rejects.toThrow('live_media_invalid')
      await mode(true)
      await drain()
      const screen = sockets.at(-1)!
      const screenPackets = screen.sent.length
      await mode(true)
      expect(sockets.at(-1)).toBe(screen)
      expect(screen.sent).toHaveLength(screenPackets)
      if (f.replyMode === 'reconnect') {
        expect(screen).not.toBe(peer)
        expect(screen.sent[0]).toMatchObject({ setup: { generationConfig: { responseModalities: ['TEXT'] } } })
      } else {
        expect(screen).toBe(peer)
        expect(screen.sent).toHaveLength(before + (f.replyMode === 'local' ? 0 : 1))
      }
      expect(mic()).toBe(true)
      f.reply?.(screen, 'mode')
      f.audio(screen, 'mode', 'AQADAA==')
      expect(events.some(e => e.type === 'audio_out')).toBe(false)
      await mode(false)
      await drain()
      const voice = sockets.at(-1)!
      if (f.replyMode === 'reconnect') expect(voice.sent[0]).toMatchObject({ setup: { generationConfig: { responseModalities: ['AUDIO'] } } })
      f.audio(voice, 'mode', 'AgAEAA==')
      expect(events.filter(e => e.type === 'audio_out')).toMatchObject([{ callId, pcmBase64: 'AgAEAA==' }])
      expect(events.filter(e => e.type === 'reply_mode')).toMatchObject([{ screenReplies: true }, { screenReplies: false }])
      expect(sockets).toHaveLength(f.replyMode === 'reconnect' ? 3 : 1)
      expect(delegateTask).not.toHaveBeenCalled()
      await manager.stopSession(callId)
      await expect(mode(true)).rejects.toThrow('live_media_invalid')
    })

    it('does not reopen a completed job when its admission arrives late or replay its result', async () => {
      const { open, delegateTask, events } = fixtureCall(f)
      const { begin, callId, finish, peer } = await open()
      let accept!: () => void
      delegateTask.mockReset().mockImplementation(() => new Promise(resolve => {
        accept = () => resolve({ ok: true, delivery: 'started', requestId: 'job' })
      }))
      begin('mic')
      f.final(peer, 'mic', request)
      if (tools.kind !== 'transcript') {
        f.reply?.(peer, 'mic')
        tools.invoke(peer, 'late', delegate, { request })
      }
      await drain()
      expect(delegateTask).toHaveBeenCalledOnce()
      finish(callId)
      accept()
      await drain()
      finish(callId)
      await drain()
      expect(events.filter(e => e.type === 'delegation_status')).toMatchObject([{ callId, status: 'completed' }])
      if (tools.kind === 'native') {
        expect(peer.sent.filter(m => expect.objectContaining(tools.output('late', true)).asymmetricMatch(m))).toHaveLength(1)
      } else if (tools.kind === 'client') {
        expect(peer.sent.filter(m => expect.objectContaining(tools.terminal('late', result)).asymmetricMatch(m))).toHaveLength(1)
      }
    })

    if (tools.kind === 'client') it('delivers an early queue result to its own ID, not the running parent', async () => {
      const { open, delegateTask, manager } = fixtureCall(f)
      const { begin, callId, finish, peer } = await open()
      begin('first')
      f.final(peer, 'first', request)
      tools.invoke(peer, 'parent', delegate, { request })
      await drain()
      let admit!: () => void
      delegateTask.mockImplementationOnce(() => new Promise(resolve => {
        admit = () => resolve({ ok: true, delivery: 'queued', requestId: 'second' })
      }))
      tools.invoke(peer, 'queued', delegate, { request: correction, delivery: 'queue' })
      await drain()
      const queued = '第二项已取消'
      manager.pushSessionUpdate(sessionId, { callId, kind: 'cancelled', status: 'cancelled', requestId: 'second',
        summary: queued, triggerVoiceResponse: false })
      finish(callId)
      expect(peer.sent).toContainEqual(expect.objectContaining(tools.terminal('parent', result)))
      expect(JSON.stringify(peer.sent)).not.toContain(queued)
      admit()
      await drain()
      expect(peer.sent).toContainEqual(expect.objectContaining(tools.terminal('queued', queued)))
      expect(delegateTask).toHaveBeenCalledTimes(2)
    })

    if (tools.kind === 'native' && tools.marks && process.platform === 'win32') {
      const batch = tools.batch
      if (batch) it('starts delegation even when an earlier mark in the batch still needs confirmation', async () => {
        const { open, delegateTask, desktopAction } = fixtureCall(f)
        const { begin, peer } = await open()
        begin('mixed')
        f.reply?.(peer, 'mixed')
        const calls = [
          { id: 'mark', name: 'annotate_screen', args: { text: '提示' } },
          { id: 'task', name: delegate, args: { request: '检查项目' } },
        ]
        batch(peer, calls)
        batch(peer, calls)
        await drain()
        expect(delegateTask).toHaveBeenCalledTimes(1)
        expect(desktopAction).not.toHaveBeenCalled()
        f.final(peer, 'mixed', '请在屏幕上写提示，然后检查项目')
        await drain()
        expect(desktopAction).toHaveBeenCalledTimes(1)
        expect(delegateTask).toHaveBeenCalledTimes(1)
        const replies = peer.sent.map(m => JSON.stringify(m)).filter(text => text.includes('"mark"') || text.includes('"task"'))
        expect(replies).toHaveLength(1)
        expect(replies[0]!.indexOf('"mark"')).toBeLessThan(replies[0]!.indexOf('"task"'))
      })

      it('holds an early mark for its own confirmed microphone turn and drops superseded marks', async () => {
        const { open, desktopAction, manager } = fixtureCall(f)
        const { begin, peer, callId } = await open()
        const place = (id: string) => {
          begin(id)
          f.reply?.(peer, id)
          tools.invoke(peer, id, 'annotate_screen', { text: id })
          tools.invoke(peer, id, 'annotate_screen', { text: id })
        }
        place('old')
        await drain()
        expect(desktopAction).not.toHaveBeenCalled()
        expect(JSON.stringify(peer.sent)).not.toContain('screen_guide_input_expired')
        f.done?.(peer, 'old')
        place('current')
        // Only item-based protocols can identify a delayed caption from the previous turn.
        if (f.interrupt !== 'bidi') f.final(peer, 'old', '请在屏幕上写old')
        await drain()
        expect(desktopAction).not.toHaveBeenCalled()
        f.final(peer, 'current', '请在屏幕上写current')
        if (f.interrupt !== 'bidi') f.final(peer, 'current', '请在屏幕上写current')
        await drain()
        expect(desktopAction).toHaveBeenCalledTimes(1)
        expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({
          intent: expect.objectContaining({ mark: expect.objectContaining({ label: 'current' }) }),
        }))
        expect(peer.sent).toContainEqual(expect.objectContaining(tools.output('current', true)))
        place('closing')
        await manager.stopSession(callId)
        f.final(peer, 'closing', '请在屏幕上写closing')
        expect(desktopAction).toHaveBeenCalledTimes(1)
      })

      it('revokes a confirmed mark on an immediate cut before desktop dispatch', async () => {
        const { open, desktopAction, manager } = fixtureCall(f)
        const { begin, peer, callId } = await open()
        begin('cut')
        f.reply?.(peer, 'cut')
        tools.invoke(peer, 'cut', 'annotate_screen', { text: '无效' })
        f.final(peer, 'cut', '请在屏幕上写无效')
        manager.interruptSession(callId)
        await drain()
        expect(desktopAction).not.toHaveBeenCalled()
      })
    }

    it('cuts playback according to the protocol and lets the next reply play', async () => {
      const { open, manager, events } = fixtureCall(f)
      const { peer, callId } = await open()
      f.reply?.(peer, 'old')
      f.audio(peer, 'old', 'AQADAA==')
      expect(manager.interruptSession(callId)).toBe(true)
      expect(events).toContainEqual({ type: 'interrupted', callId })
      if (f.interrupt === 'cancel') {
        expect(peer.sent).toContainEqual(expect.objectContaining({ type: 'response.cancel' }))
        f.audio(peer, 'old', 'BAAGAA==')
      } else if (f.interrupt === 'bidi') {
        expect(peer.sent).toContainEqual({ clientContent: { turns: [], turnComplete: true } })
        f.audio(peer, 'old', 'BAAGAA==')
        f.done?.(peer, 'old')
      }
      f.reply?.(peer, 'new')
      f.audio(peer, 'new', 'BwAJAA==')
      expect(events.filter(e => e.type === 'audio_out').map(e => e.pcmBase64)).toEqual(['AQADAA==', 'BwAJAA=='])
    })

    it('retires old callbacks and audio on hangup and isolates a redial of the same session', async () => {
      const { open, manager, events, delegateTask, persistTurn } = fixtureCall(f)
      const old = await open()
      old.begin('one')
      f.final(old.peer, 'one', '你好')
      f.done?.(old.peer, 'one')
      expect(await manager.stopSession(old.callId)).toBe(true)
      expect(old.peer.closed).toBe(true)
      expect(old.mic()).toBe(false)
      expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ userText: '你好', modelId: f.model }))
      expect(events.filter(e => e.type === 'status' && e.status === 'ended')).toHaveLength(1)
      const current = await open()
      expect(current.callId).not.toBe(old.callId)
      const count = events.length
      f.audio(old.peer, 'one', 'AQADAA==')
      f.final(old.peer, 'one', request)
      if (tools.kind !== 'transcript') tools.invoke(old.peer, 'late', delegate, { request })
      old.finish(old.callId)
      old.peer.callbacks.closed(1000, 'late close')
      await drain()
      expect(delegateTask).not.toHaveBeenCalled()
      expect(events).toHaveLength(count)
      expect(JSON.stringify(current.peer.sent)).not.toContain(result)
      expect(current.mic()).toBe(true)
    })

    if (resume) it('ignores packets and close callbacks from the retired connection during continuation', async () => {
      const { open, manager, sockets, events } = fixtureCall(f)
      const { callId, peer } = await open()
      resume(peer)
      await drain()
      expect(sockets).toHaveLength(2)
      const replacement = sockets[1]!
      f.audio(peer, 'retired', 'AQADAA==')
      peer.callbacks.closed(1000, 'late close')
      expect(manager.hasActiveCall()).toBe(true)
      f.reply?.(replacement, 'new')
      f.audio(replacement, 'new', 'BwAJAA==')
      expect(events.filter(e => e.type === 'audio_out')).toMatchObject([{ callId, pcmBase64: 'BwAJAA==' }])
    })

    if (f.interrupt === 'bidi' && tools.kind === 'native') {
      it('keeps receipts and cancellations out of a replacement Bidi model', async () => {
        const config = f.config()
        config.voiceSettings = { live: { ...config.voiceSettings?.live, videoModel: 'gemini-4-live' } }
        const { open, manager, sockets, delegateTask } = fixtureCall({ ...f, config: () => config })
        const { peer, callId } = await open()
        let finish!: () => void
        delegateTask.mockReset().mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ ok: true, delivery: 'started', requestId: 'old-job' })
        })).mockResolvedValue({ ok: true, delivery: 'started', requestId: 'new-job' })
        tools.invoke(peer, 'same', delegate, { request })
        await drain()
        await manager.handleMedia({ callId, type: 'frame', data: jpeg })
        await drain()
        const next = sockets[1]!
        expect(next.sent[0]).toMatchObject({ setup: { model: expect.stringContaining('gemini-4-live') } })
        finish()
        await drain()
        expect(next.sent.some(p => p.toolResponse)).toBe(false)
        tools.invoke(next, 'same', delegate, { request: '检查项目' })
        await drain()
        expect(delegateTask).toHaveBeenCalledTimes(2)
        expect(next.sent.filter(p => p.toolResponse)).toMatchObject([tools.output('same', true)])
        expect(JSON.stringify(next.sent)).toContain('new-job')
      })

      it('discards late Bidi audio after a server cut and resumes on the next speech boundary', async () => {
        const { open, events } = fixtureCall(f)
        const { peer, begin } = await open()
        f.audio(peer, 'old', 'AQADAA==')
        peer.serverSendJson({ serverContent: { interrupted: true } })
        f.audio(peer, 'old', 'BAAGAA==')
        begin('next')
        f.final(peer, 'next', '继续')
        f.audio(peer, 'next', 'BwAJAA==')
        expect(events.filter(e => e.type === 'audio_out').map(e => e.pcmBase64)).toEqual(['AQADAA==', 'BwAJAA=='])
      })

      it.each([true, false])('starts a fresh Bidi turn after a manual cut without turnComplete (interim %s)', async interim => {
        const { open, manager, events, desktopAction } = fixtureCall(f)
        const { peer, begin, mic, callId } = await open()
        begin('old')
        f.final(peer, 'old', '你好')
        f.audio(peer, 'old', 'AQADAA==')
        expect(manager.interruptSession(callId)).toBe(true)
        f.audio(peer, 'old', 'BAAGAA==')
        peer.serverSendJson({ serverContent: { outputTranscription: { text: '旧回复' } } })
        if (interim) begin('new')
        else expect(mic()).toBe(true)
        const mark = tools.marks && process.platform === 'win32'
        if (mark && interim) tools.invoke(peer, 'fresh', 'annotate_screen', { text: '新的' })
        f.final(peer, 'new', '请在屏幕上写新的')
        if (mark && !interim) tools.invoke(peer, 'fresh', 'annotate_screen', { text: '新的' })
        f.audio(peer, 'new', 'BwAJAA==')
        await drain()
        expect(events.filter(e => e.type === 'audio_out').map(e => e.pcmBase64)).toEqual(['AQADAA==', 'BwAJAA=='])
        expect(events.some(e => e.type === 'transcript' && e.text.includes('旧回复'))).toBe(false)
        expect(events).toContainEqual(expect.objectContaining({ type: 'transcript', role: 'user', text: '请在屏幕上写新的' }))
        if (mark) {
          expect(desktopAction).toHaveBeenCalledTimes(1)
          expect(peer.sent).toContainEqual(expect.objectContaining(tools.output('fresh', true)))
        }
      })

      const batch = tools.batch
      if (tools.marks && process.platform === 'win32') {
        it('waits for explicit Bidi finality even when the final signal contains no text', async () => {
          const { open, desktopAction } = fixtureCall(f)
          const { peer, mic } = await open()
          expect(mic()).toBe(true)
          peer.serverSendJson({ serverContent: { inputTranscription: { text: '请在屏幕上写你好', finished: false } } })
          tools.invoke(peer, 'pending', 'annotate_screen', { text: '你好' })
          await drain()
          expect(desktopAction).not.toHaveBeenCalled()
          expect(peer.sent.some(p => p.toolResponse)).toBe(false)
          peer.serverSendJson({ serverContent: { inputTranscription: { finished: true } } })
          await drain()
          expect(desktopAction).toHaveBeenCalledTimes(1)
          expect(peer.sent.filter(p => p.toolResponse)).toMatchObject([tools.output('pending', true)])
        })

        if (batch) it.each(['interim', 'unfinished'])('returns an ordered Bidi mark and hangup receipt with %s input', async phase => {
          const { open, desktopAction } = fixtureCall(f)
          const { peer, begin } = await open()
          begin('unfinished')
          if (phase === 'unfinished') {
            peer.serverSendJson({ serverContent: { inputTranscription: { text: '请在屏幕上写再见', finished: false } } })
          }
          batch(peer, [
            { id: 'mark', name: 'annotate_screen', args: { text: '再见' } },
            { id: 'end', name: 'end_voice_call', args: {} },
          ])
          await drain()
          expect(desktopAction).not.toHaveBeenCalled()
          expect(peer.sent.filter(p => p.toolResponse)).toMatchObject([{ toolResponse: { functionResponses: [
            { id: 'mark', response: { result: { ok: false, silent: true } } },
            { id: 'end', response: { result: { ok: true, closing: true } } },
          ] } }])
        })
      }

      if (batch) it('keeps the entire pending Bidi batch across a checkpoint and replay', async () => {
        const { open, sockets, delegateTask } = fixtureCall(f)
        const { peer, begin } = await open()
        let finish!: () => void
        // The fixture supplies the first admission. Keep only the second one pending.
        delegateTask.mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ ok: true, delivery: 'steered', requestId: 'job' })
        }))
        const calls = [
          { id: 'first', name: delegate, args: { request } },
          { id: 'second', name: delegate, args: { request: correction, delivery: 'steer' } },
        ]
        begin('one')
        f.final(peer, 'one', request)
        batch(peer, calls)
        await drain()
        expect(delegateTask).toHaveBeenCalledTimes(2)
        expect(peer.sent.some(p => p.toolResponse)).toBe(false)
        peer.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'mid-batch' } })
        peer.serverSendJson({ goAway: {} })
        await drain()
        const next = sockets[1]!
        expect(next.sent[0]).toMatchObject({ setup: { sessionResumption: { handle: 'mid-batch' } } })
        batch(next, calls)
        await drain()
        finish()
        await drain()
        expect(delegateTask).toHaveBeenCalledTimes(2)
        expect(next.sent.filter(p => p.toolResponse)).toMatchObject([{ toolResponse: {
          functionResponses: calls.map(({ id }) => ({ id, response: { result: { ok: true } } })),
        } }])
      })

      it('replays an uncheckpointed receipt once on the resumed Bidi stream without repeating the action', async () => {
        const { open, sockets, delegateTask, events } = fixtureCall(f)
        const { peer, begin } = await open()
        peer.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'before-tool' } })
        begin('one')
        f.final(peer, 'one', request)
        tools.invoke(peer, 'pending', delegate, { request })
        await drain()
        peer.serverSendJson({ goAway: {} })
        await drain()
        const next = sockets[1]!
        expect(next.sent[0]).toMatchObject({ setup: { sessionResumption: { handle: 'before-tool' } } })
        tools.invoke(next, 'pending', delegate, { request })
        tools.invoke(next, 'pending', delegate, { request })
        await drain()
        expect(delegateTask).toHaveBeenCalledTimes(1)
        expect(events.filter(e => e.type === 'tool_call')).toMatchObject([
          { callKey: 'pending', status: 'running' }, { callKey: 'pending', status: 'completed' },
        ])
        expect(events.filter(e => e.type === 'delegation_status' && e.status === 'working')).toHaveLength(1)
        for (const connection of [peer, next]) {
          expect(connection.sent.filter(p => p.toolResponse)).toMatchObject([tools.output('pending', true)])
        }
      })
    }
  })
}
