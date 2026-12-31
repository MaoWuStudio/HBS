// SPDX-License-Identifier: MPL-2.0
import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { installLiveVoiceCleanup } from './test-support/live-voice-harness'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { LiveVoiceSessionManager } from './live-voice-session-service'

// Opt-in loopback probe. Supply synthetic 16kHz mono PCM16 WAV asking to
// click 1 through 20. Never execute tools, record the desktop or use real keys.
const { HBS_DUPLEX_WAV: wav, HBS_DUPLEX_PORT: port, HBS_DUPLEX_MODEL: model } = process.env
const adaptive = process.env.HBS_DUPLEX_ADAPTIVE === '1'
installLiveVoiceCleanup()
it.skipIf(!wav || !port || !model)('delegates synthetic speech through a running native duplex bridge exactly once', async () => {
  expect(port).toMatch(/^\d+$/u)
  const file = await readFile(wav!)
  expect(file.toString('ascii', 0, 4)).toBe('RIFF')
  expect(file.toString('ascii', 8, 12)).toBe('WAVE')
  expect([file.readUInt16LE(20), file.readUInt16LE(22), file.readUInt32LE(24), file.readUInt16LE(34)]).toEqual([1, 1, 16000, 16])
  const data = file.indexOf('data', 36)
  expect(data).toBeGreaterThan(0)
  const pcm = file.subarray(data + 8, data + 8 + file.readUInt32LE(data + 4))
  const id = 'api_duplex_test'
  const baseUrl = 'http://127.0.0.1:' + port + '/v1'
  const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
  const clock = performance.now()
  let mic = 0
  const elapsed = () => Math.round(performance.now() - mic)
  const times: Record<string, number> = {}
  const delegateTask = vi.fn((_input: unknown) => {
    times.delegation = elapsed()
    return { ok: true, delivery: 'started' as const, requestId: 'isolated-tool' }
  })
  const outputs: string[] = []
  const events: string[] = []
  try {
    const started = await manager.startSession({ sessionId: 'isolated', screenReplies: true }, {
      configSnapshot: {
        activeMode: 'api', providers: { [id]: { baseUrl, defaultModel: model!, ...(adaptive && {
          localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'live',
            generationModels: { [model!]: { enabled: true, kind: 'live' } } },
        }) } },
        voiceSettings: { live: { execution: id, channelId: id, localRoutes: {
          [id]: { model: model!, protocol: 'duplex', toolMode: adaptive ? 'auto' : 'native', video: adaptive },
        } } },
      },
      readSessionMetadata: () => ({}), persistTurn: async () => true,
      ...(adaptive && { fetchImpl: fetch }),
      executeTool: async () => ({ ok: false, error: 'probe_only' }),
      sessionAgentBridge: { delegateTask: async input => delegateTask(input), cancelTask: vi.fn() },
      onEvent: event => {
        events.push(event.type)
        if (event.type === 'transcript' && event.final && event.role === 'user') times.final ??= elapsed()
        if (event.type === 'transcript' && event.role === 'assistant') times.firstOutput ??= elapsed()
      },
      connectWebSocket(url, headers, observer) {
        expect(url).toBe('ws://127.0.0.1:' + port + '/v1/realtime?duplex=1')
        expect(headers).toEqual({})
        const ws = new WebSocket(url)
        ws.onopen = () => observer.opened()
        ws.onmessage = event => observer.message(event.data)
        ws.onerror = () => observer.error(new Error('loopback_connection_error'))
        ws.onclose = event => observer.closed(event.code, event.reason)
        return {
          send(packet) {
            if (packet.includes('"type":"function_call_output"')) outputs.push(packet)
            ws.send(packet)
          },
          close() { ws.close() },
        }
      },
    })
    expect(started).toMatchObject({ ok: true, inputSampleRate: 16000, videoAvailable: adaptive })
    mic = performance.now()
    times.setup = Math.round(mic - clock)
    for (let offset = 0; offset < pcm.length || elapsed() < (times.delegation ?? 35000) + 4000; offset += 1600) {
      const chunk = offset < pcm.length ? pcm.subarray(offset, offset + 1600) : Buffer.alloc(1600)
      expect(manager.sendAudioChunk({ callId: started.callId!, pcmBase64: chunk.toString('base64'), sampleRate: 16000 })).toBe(true)
      // Anchor sends to the audio clock. Rounding every individual wake-up
      // to a scheduler tick otherwise accumulates over the whole utterance.
      await wait(Math.max(0, (offset + 1600) / 32 - elapsed()))
    }
    expect(events).not.toContain('local_tools_unavailable')
    expect(events).not.toContain('audio_out')
    expect(delegateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      callId: started.callId, sessionId: 'isolated', request: expect.stringMatching(/20|二十/u),
    }))
    expect(outputs).toHaveLength(1)
    expect(outputs[0]).toContain('isolated-tool')
  } finally {
    console.info('Local duplex probe (ms)', times, 'outputs', outputs.length)
    await manager.shutdownAll()
  }
}, 90000)
