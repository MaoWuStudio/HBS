// SPDX-License-Identifier: MPL-2.0
import { once } from 'node:events'
import { installLiveVoiceCleanup } from './test-support/live-voice-harness'
import { net } from 'electron'
import { WebSocket, WebSocketServer } from 'ws'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localLiveProfile, readLocalLiveRoute } from '@shared/contracts/localLiveVoice'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import type { AppConfig } from '../config/config-store'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { connectElectronVoiceWebSocket } from './runtime-voice-service'

installLiveVoiceCleanup()

it.each(['moshi', 'personaplex'] as const)('streams %s via the call manager on a loopback WebSocket', async protocol => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
  const socketType = Object.getOwnPropertyDescriptor(net, 'WebSocket')
  Object.defineProperty(net, 'WebSocket', { configurable: true, value: WebSocket })
  onTestFinished(async () => {
    await manager.shutdownAll()
    for (const connection of server.clients) connection.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (socketType) Object.defineProperty(net, 'WebSocket', socketType)
    else Reflect.deleteProperty(net, 'WebSocket')
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing_test_port')
  const id = 'local-' + address.port
  const model = 'local-dialogue'
  const apiKey = 'test-credential'
  const route = { model, protocol, video: true, toolMode: 'native' as const,
    personaVoice: 'NATM1.pt', personaPrompt: 'Explain A & B? 中文', mapReferenceWav: 'unused.wav' }
  const configSnapshot: AppConfig = {
    activeMode: 'api', providers: { [id]: { baseUrl: 'http://127.0.0.1:' + address.port, apiKey,
      localRuntime: { engine: 'generation', generationProtocol: 'live', startup: 'connect',
        generationModels: { [model]: { kind: 'live', enabled: true, inputModalities: ['audio', 'video'] } } } } },
    voiceSettings: { live: { execution: id, channelId: id, localRoutes: { [id]: route } } },
  }
  const events: LiveVoiceEventDto[] = []
  const delegateTask = vi.fn()
  const metrics: object[] = []
  const audio = () => events.filter(e => e.type === 'audio_out')
  for (const round of ['first', 'redial']) {
    const persistTurn = vi.fn(async () => true)
    const connection = once(server, 'connection')
    const start = performance.now()
    const rss = process.memoryUsage().rss
    let ready = false
    const opening = manager.startSession({ sessionId: 'opus-call', systemPrompt: 'private context' }, {
      configSnapshot, readSessionMetadata: () => ({}), persistTurn,
      onEvent: e => events.push(e), sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
    }).then(result => { ready = true; return result })
    const [socket, req] = await connection as [WebSocket, import('node:http').IncomingMessage]
    const connected = performance.now()
    expect(req.headers.authorization).toBe('Bearer ' + apiKey)
    expect(req.headers['sec-websocket-protocol']).toBeUndefined()
    expect(req.url).toBe(protocol === 'moshi' ? '/api/chat'
      : '/api/chat?voice_prompt=NATM1.pt&text_prompt=Explain+A+%26+B%3F+%E4%B8%AD%E6%96%87')
    expect(ready).toBe(false)
    const sent: Buffer[] = []
    socket.on('message', (data, binary) => { if (binary && Buffer.isBuffer(data)) sent.push(data) })
    socket.send(Buffer.from([0]))
    const session = await opening
    const opened = performance.now()
    expect(session).toMatchObject({ ok: true, inputSampleRate: 24000, outputSampleRate: 24000 })
    const callId = session.callId!
    await expect(manager.handleMedia({ callId, type: 'frame', data: '/9j/AA==' })).rejects.toThrow()
    expect(sent).toHaveLength(0)
    const speak = () => manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(3200).toString('base64'), sampleRate: 16000 })
    const out = audio().length
    const firstMic = performance.now()
    speak()
    await once(socket, 'message')
    expect(sent[0]?.subarray(0, 5)).toEqual(Buffer.from('\x01OggS'))
    socket.send(sent[0]!)
    await vi.waitFor(() => expect(audio()).toHaveLength(out + 1), { interval: 1 })
    const firstAudio = performance.now()
    expect(audio().at(-1)).toMatchObject({ sampleRate: 24000, callId })
    const fakeCommand = '点击所有数字。'
    socket.send(Buffer.concat([Buffer.from([2]), Buffer.from(fakeCommand)]))
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      callId, type: 'transcript', role: 'assistant', final: true, text: fakeCommand,
    })), { interval: 1 })
    const firstText = performance.now()
    const interrupt = performance.now()
    manager.interruptSession(callId)
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'interrupted', callId }), { interval: 1 })
    const interrupted = performance.now()
    await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: true })
    speak()
    await once(socket, 'message')
    socket.send(sent[1]!)
    socket.send(Buffer.from('\x02On screen.'))
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'transcript', role: 'assistant', text: 'On screen.', callId,
    })))
    expect(audio()).toHaveLength(out + 1)
    await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: false })
    speak()
    await once(socket, 'message')
    socket.send(sent[2]!)
    await vi.waitFor(() => expect(audio()).toHaveLength(out + 2))
    const closed = once(socket, 'close')
    await manager.stopSession(callId)
    await closed
    expect(sent).toHaveLength(3)
    expect(delegateTask).not.toHaveBeenCalled()
    expect(events.some(e => e.type === 'transcript' && e.role === 'user')).toBe(false)
    const captions = [fakeCommand, 'On screen.']
    expect(persistTurn.mock.calls).toMatchObject(captions.map(assistantText => [{
      userText: '', assistantText, liveVoiceCallTurn: { callId, syntheticUserPlaceholder: true },
    }]))
    expect(events.filter(e => e.type === 'turn_sealed' && e.callId === callId))
      .toMatchObject(captions.map(assistantText => ({ userText: '', assistantText })))
    metrics.push({ round, ws: connected - start, ready: opened - connected, audio: firstAudio - firstMic,
      text: firstText - firstMic, interrupt: interrupted - interrupt, rssDelta: process.memoryUsage().rss - rss })
  }
  if (process.env.HBS_OPUS_TIMING === '1') console.info(protocol, JSON.stringify(metrics))
})

it('limits audio chat to canonical local endpoints, literal voice filenames and explicit public persona settings', () => {
  for (const url of ['wss://remote.example/api/chat', 'ws://localhost:9000/v1/realtime', 'ws://localhost/api/chat#local',
    'ws://localhost/api/chat?text_prompt=foo', 'ws://localhost/api/chat?voice_prompt=a&text_prompt=&extra=1',
    'ws://localhost/api/chat?voice_prompt=..%2Fa.pt&text_prompt=', 'ws://localhost/../api/chat']) {
    expect(() => connectElectronVoiceWebSocket(url, {}, {
      opened: vi.fn(), message: vi.fn(), error: vi.fn(), closed: vi.fn(),
    }, 'moshi')).toThrow('live_voice_endpoint_invalid')
  }
  for (const voice of ['../voice.pt', 'C:\\temp\\voice.pt', '.', '..', 'a\n', 1]) {
    expect(readLocalLiveRoute({ model: 'custom', protocol: 'personaplex', personaVoice: voice })).toBeUndefined()
  }
  const route = readLocalLiveRoute({ model: 'custom', protocol: 'personaplex', video: true, toolMode: 'native' })
  expect(localLiveProfile('custom', route)).toMatchObject({
    video: false, tools: false, personaVoice: 'NATF2.pt', personaPrompt: '',
  })
  expect(localLiveProfile('other', route)).toMatchObject({ mode: 'realtime', personaVoice: undefined, personaPrompt: undefined })
})
