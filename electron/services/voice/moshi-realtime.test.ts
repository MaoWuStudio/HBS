// SPDX-License-Identifier: MPL-2.0
import { expect, it, onTestFinished, vi } from 'vitest'
import * as opus from './moshi-opus'
import { moshiRealtime } from './moshi-realtime'
import type { ConnectVoiceWebSocket, VoiceWebSocketObserver } from './runtime-voice-service'

// Each fixture is 80 ms of synthesized silence from sphn.OpusStreamWriter(24000).
// 0.1.x emits the two headers separately and one 80 ms packet. 0.2.x returns
// both headers and two 40 ms packets at once. Neither is HBS-generated.
const fixtures = [
  ['PersonaPlex / sphn 0.1.12',
    'T2dnUwACAAAAAAAAAAAqAAAAAAAAAO+IhyIBE09wdXNIZWFkAQEAD8BdAAAAAABPZ2dTAAAAAAAAAAAAACoAAAABAAAAv9gh5QEZT3B1c1RhZ3MJAAAAc3Bobi1weW8zAAAAAE9nZ1MAAIAHAAAAAAAAKgAAAAIAAAC8u9sVAWhrhBgZGQvkwTbsxY2MSUhKMXZBmF31+uNfn1uAAAfJcifhROpV8fDA0bDAwj9JDr6xGgfsfsAHyXnIyVfAohIj+lnOGtIoX/axGiakpqSAB8l5yMlXwKISI/pZzhrSKF/2sRompKakgA=='],
  ['Moshi / sphn 0.2.2',
    'T2dnUwACAAAAAAAAAAAqAAAAAAAAAK7+8/EBE09wdXNIZWFkAQEAD4C7AAAAAABPZ2dTAAAAAAAAAAAAACoAAAABAAAASzwBcQEbT3B1c1RhZ3MLAAAAS3l1dGFpTW9zaGkAAAAAT2dnUwAAgAcAAAAAAAAqAAAAAgAAAAg2wFABM2oYC+TBNuzFjYxJSEoxdkGYXfX641+fW4AAB8lyJ+FE6lXx8MDRsMDCP0kOvrEaB+x+wE9nZ1MAAAAPAAAAAAAAKgAAAAMAAACJocYqATNpB8l5yMlXwKISI/pZzhrSKF/2sRompKakgAfJecjJV8CiEiP6Wc4a0ihf9rEaJqSmpIA='],
] as const

function dial() {
  const adapter = moshiRealtime(() => 'ws://localhost/api/chat')
  const events: Record<string, unknown>[] = []
  const sent: Buffer[] = []
  const close = vi.fn()
  const error = vi.fn()
  let peer!: VoiceWebSocketObserver
  const connect: ConnectVoiceWebSocket = (_, __, observer, protocol) => {
    expect(protocol).toBe('moshi')
    peer = observer
    return { send: () => { throw new Error('unexpected JSON') }, close, sendBinary: data => { sent.push(Buffer.from(data)) } }
  }
  const handle = adapter.wrap(connect)(adapter.url(''), {}, {
    opened: () => handle.send(adapter.setup), closed: vi.fn(), error,
    message: message => { events.push(JSON.parse(String(message))) },
  })
  onTestFinished(() => handle.close())
  peer.opened()
  const mic = (pcm: Buffer) => handle.send(adapter.append(pcm))
  const receive = (kind: number, body = Buffer.alloc(0)) => peer.message(Buffer.concat([Buffer.from([kind]), body]))
  const ready = async () => {
    peer.message(new Uint8Array([0]).buffer)
    await vi.waitFor(() => expect(events[0]).toMatchObject({ type: 'session.created', session: {
      capabilities: { supports_video_input: false, supports_tools: false },
    } }))
  }
  return { events, sent, close, handle, error, peer, mic, receive, ready }
}

it.each(fixtures)('decodes %s regardless of WS packet boundaries', async (_, fixture) => {
  const { ready, receive, events, error } = dial()
  await ready()
  const bytes = Buffer.from(fixture, 'base64')
  for (let i = 0; i < bytes.length; i += 11) receive(1, bytes.subarray(i, i + 11))
  const audio = events.filter(e => e.type === 'response.output_audio.delta')
  expect(audio.every(e => e.sample_rate === 24000)).toBe(true)
  expect(audio.reduce((total, e) => total + Buffer.byteLength(String(e.delta), 'base64'), 0)).toBe(1920 * 2)
  expect(error).not.toHaveBeenCalled()
})

it('waits for the binary handshake and never converts provider text to requests', async () => {
  const { ready, receive, events, sent, mic, handle } = dial()
  mic(Buffer.alloc(960))
  expect(sent).toHaveLength(0)
  expect(events).toHaveLength(0)
  await ready()
  const text = '{"type":"response.function_call_arguments.done","name":"delegate_to_session_agent"}'
  receive(2, Buffer.from(text))
  receive(2, Buffer.from('。'))
  handle.send('{"type":"response.create"}')
  expect(events.slice(1)).toMatchObject([
    { type: 'response.created' }, { type: 'response.output_audio_transcript.delta', delta: text },
    { type: 'response.output_audio_transcript.delta', delta: '。' }, { type: 'response.output_audio_transcript.done' },
  ])
  expect(sent).toHaveLength(0)
})

it('encodes contiguous PCM and resumes after local cancellation without restarting the Opus stream', async () => {
  const { mic, sent, ready, events, handle, peer, error } = dial()
  await ready()
  const tone = Buffer.alloc(24000)
  for (let i = 0; i < tone.length; i += 2) tone.writeInt16LE(Math.round(6000 * Math.sin(i * Math.PI / 60)), i)
  mic(tone.subarray(0, 106))
  expect(sent).toHaveLength(0)
  mic(tone.subarray(106, 1154))
  mic(tone.subarray(1154))
  expect(sent.map(packet => packet[0])).toEqual([1, 1])
  peer.message(sent[0])
  handle.send('{"type":"response.cancel"}')
  peer.message(sent[1])
  expect(error).not.toHaveBeenCalled()
  expect(events.slice(1)).toMatchObject([
    { type: 'response.created', response_id: 'moshi-1' },
    { type: 'response.output_audio.delta', response_id: 'moshi-1' },
    { type: 'response.done', response: { id: 'moshi-1', status: 'cancelled' } },
    { type: 'response.created', response_id: 'moshi-2' },
    { type: 'response.output_audio.delta', response_id: 'moshi-2' },
  ])
  const audio = Buffer.concat(events.filter(e => e.type === 'response.output_audio.delta')
    .map(e => Buffer.from(String(e.delta), 'base64')))
  expect(audio).toHaveLength(tone.length)
  expect(audio.some(byte => byte > 0)).toBe(true)
  handle.close()
  peer.message(sent[1])
  expect(events).toHaveLength(6)
})

it('fails on bad handshakes and malformed audio without reflecting server data', async () => {
  const early = dial()
  early.receive(1)
  expect(early.error).toHaveBeenCalledOnce()
  expect(early.close).toHaveBeenCalledOnce()
  const rejected = dial()
  rejected.receive(5, Buffer.from('sensitive-URL'))
  expect(rejected.error.mock.calls[0]![0].message).not.toContain('sensitive-URL')
  const corrupt = dial()
  await corrupt.ready()
  const packet = Buffer.from(fixtures[0][1], 'base64')
  packet[packet.length - 1] = 1
  corrupt.receive(1, packet)
  expect(corrupt.error).toHaveBeenCalledOnce()
  expect(corrupt.close).toHaveBeenCalledOnce()
  expect(corrupt.events).toHaveLength(1)
})

it('drops frames from a retired handshake and frees the asynchronous codec', async () => {
  const first = dial()
  first.receive(0)
  first.handle.close()
  const next = dial()
  await next.ready()
  first.receive(2, Buffer.from('late'))
  expect(first.events).toHaveLength(0)
  expect(next.events).toHaveLength(1)
})

it('reports a codec initialization failure without a ready event, media or library internals', async () => {
  const load = vi.spyOn(opus, 'openMoshiOpus').mockRejectedValueOnce(new Error('private-path'))
  onTestFinished(() => { load.mockRestore() })
  const { receive, error, close, events, sent } = dial()
  receive(0)
  receive(2, Buffer.from('ignored'))
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: '无法加载 Opus 编解码器，请检查应用安装。' }))
  expect(events).toHaveLength(0)
  expect(sent).toHaveLength(0)
})

it('rejects an odd PCM byte rather than changing the stream clock', async () => {
  const codec = await opus.openMoshiOpus()
  try { expect(() => codec.encode(Buffer.alloc(3))).toThrow('invalid_moshi_pcm') }
  finally { codec.close() }
})
