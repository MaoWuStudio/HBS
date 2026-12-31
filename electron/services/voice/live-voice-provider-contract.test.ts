// SPDX-License-Identifier: MPL-2.0
import { expect, it, onTestFinished, vi } from 'vitest'
import { LIVE_VOICE_PROVIDER_IDS } from '@shared/contracts/voiceRouting'
import { realtimeModels } from '@shared/providers/capabilities/realtimeVoice'
import { createGoogleLiveConfig, createOpenAiLiveConfig, installLiveVoiceCleanup } from './test-support/live-voice-harness'
import { defineLiveVoiceProviderContract, type LiveProviderFixture } from './test-support/live-voice-provider.contract'

installLiveVoiceCleanup()

type Wire = Omit<LiveProviderFixture, 'config' | 'model' | 'provider' | 'inputRate' | 'setup' | 'image'>
const append = (audio: string) => ({ type: 'input_audio_buffer.append', audio })
const image = (image: string) => ({ type: 'input_image_buffer.append', image })
const transcription = 'conversation.item.input_audio_transcription.'
const updated: Wire['handshake'] = (peer, p) => {
  if (p.type === 'session.update') queueMicrotask(() => peer.serverSendJson({ type: 'session.updated' }))
}
const realtime: Wire = {
  handshake: updated, outputRate: 24000, microphone: append,
  begin: ({ serverSendJson: send }, item_id) => {
    send({ type: 'input_audio_buffer.speech_started', item_id })
    send({ type: transcription + 'delta', item_id, delta: '请在屏幕上写临时内容' })
    send({ type: 'input_audio_buffer.speech_stopped', item_id })
  },
  final: (peer, item_id, transcript) => peer.serverSendJson({ type: transcription + 'completed', item_id, transcript }),
  reply: (peer, id) => peer.serverSendJson({ type: 'response.created', response: { id } }),
  done: (peer, id) => peer.serverSendJson({ type: 'response.done', response: { id, status: 'completed' } }),
  audio: (peer, response_id, delta) => peer.serverSendJson({ type: 'response.output_audio.delta', response_id, delta }),
  interrupt: 'cancel',
  tools: {
    kind: 'native', marks: true,
    invoke: (peer, call_id, name, args) => peer.serverSendJson({
      type: 'response.function_call_arguments.done', call_id, name, arguments: JSON.stringify(args),
    }),
    output: (call_id, ok) => ({ type: 'conversation.item.create', item: expect.objectContaining({
      type: 'function_call_output', call_id, output: expect.stringContaining('"ok":' + ok),
    }) }),
  },
}
const durationLimit: NonNullable<Wire['resume']> = peer => peer.callbacks.closed(1008, 'session duration limit')

const openai: LiveProviderFixture = {
  nextModel: 'gpt-realtime-99.9',
  ...realtime, provider: 'openai', model: 'gpt-realtime-2.1', config: createOpenAiLiveConfig, inputRate: 24000,
  setup: { type: 'session.update', session: { type: 'realtime', audio: { input: { format: { rate: 24000 } } } } },
  image: 'rtc',
  resume: peer => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    vi.setSystemTime(Date.now() + 60_000)
    durationLimit(peer)
  },
}

const google: LiveProviderFixture = {
  nextModel: 'gemini-99.9-live',
  provider: 'google', model: 'gemini-3.8-live', config: createGoogleLiveConfig, inputRate: 16000, outputRate: 24000,
  setup: { setup: { model: 'models/gemini-3.8-live', sessionResumption: {} } },
  handshake: (peer, p) => { if (p.setup) queueMicrotask(() => peer.serverSendJson({ setupComplete: {} })) },
  // Bidi carries the source clock in the MIME type instead of resampling on the host.
  microphone: () => ({ realtimeInput: { audio: { data: Buffer.alloc(960, 3).toString('base64'), mimeType: 'audio/pcm;rate=24000' } } }),
  image: data => ({ realtimeInput: { video: { data, mimeType: 'image/jpeg' } } }),
  begin: peer => peer.serverSendJson({ serverContent: { interimInputTranscription: { text: '请在屏幕上写临时内容' } } }),
  final: (peer, _, text) => peer.serverSendJson({ serverContent: { inputTranscription: { text } } }),
  done: peer => peer.serverSendJson({ serverContent: { turnComplete: true } }),
  audio: (peer, _, data) => peer.serverSendJson({ serverContent: { modelTurn: { parts: [{ inlineData: { data } }] } } }),
  interrupt: 'bidi',
  replyMode: 'reconnect',
  tools: {
    kind: 'native', marks: true,
    invoke: (peer, id, name, args) => peer.serverSendJson({ toolCall: { functionCalls: [{ id, name, args }] } }),
    batch: (peer, functionCalls) => peer.serverSendJson({ toolCall: { functionCalls } }),
    output: (id, ok) => ({ toolResponse: { functionResponses: [expect.objectContaining({
      id, response: { result: expect.objectContaining({ ok }) },
    })] } }),
  },
  resume: peer => {
    peer.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'checkpoint' } })
    peer.serverSendJson({ goAway: {} })
  },
}

const vertex: LiveProviderFixture = {
  ...google, channel: 'google-vertex',
  config: () => ({ activeMode: 'api', providers: { 'google-vertex': {
    apiKey: 'AQ.vertex-bound-key', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-voice/locations/global/endpoints/openapi',
  } } }),
  setup: { setup: { model: 'projects/hbs-voice/locations/global/publishers/google/models/gemini-3.8-live' } },
}

const duplex: LiveProviderFixture = {
  provider: 'google', model: 'gemini-live-duplex-1', inputRate: 16000, outputRate: 24000,
  config: () => createGoogleLiveConfig({ googleModel: 'gemini-live-duplex-1' }),
  setup: { event_type: 'interaction.create', store: false, model: 'gemini-live-duplex-1' },
  handshake: (peer, p) => {
    if (p.event_type === 'interaction.create') peer.serverSendJson({ event_type: 'interaction.created' })
    if (p.event_type === 'interaction.complete') peer.serverSendJson({ event_type: 'interaction.completed' })
  },
  microphone: data => ({ event_type: 'input.audio.append', data }),
  image: data => ({ event_type: 'input.video.append', mime_type: 'image/jpeg', data }),
  begin: (peer, transcript_id) => peer.serverSendJson({ event_type: 'output.transcript.start', transcript_id, source: 'user' }),
  final: (peer, transcript_id, text) => {
    peer.serverSendJson({ event_type: 'output.transcript.delta', transcript_id, text })
    peer.serverSendJson({ event_type: 'output.transcript.stop', transcript_id })
  },
  audio: (peer, _, data) => peer.serverSendJson({ event_type: 'output.audio.append', data }),
  interrupt: 'continuous',
  replyMode: 'local',
  tools: {
    kind: 'native', marks: true,
    invoke: (peer, call_id, name, args) => peer.serverSendJson({ event_type: 'function_call', call_id, name, arguments: args }),
    output: (call_id, ok) => ({ event_type: 'function_result', call_id, is_error: !ok, result: expect.objectContaining({ ok }) }),
  },
}

const meta: LiveProviderFixture = {
  provider: 'meta_muse', model: 'muse-realtime-voice-1.0', inputRate: 24000, outputRate: 24000, image: false,
  config: () => ({ activeMode: 'api', providers: { meta_muse: { apiKey: 'fixture' } } }),
  setup: { model: 'muse-realtime-voice-1.0', session: { delegation: { type: 'CLIENT' } } },
  handshake: (peer, p) => { if (p.authorization) peer.serverSendJson({ type: 'session.created', message: {} }) },
  microphone: audio => ({ type: 'input_audio_buffer.append', message: append(audio) }),
  begin: peer => peer.serverSendJson({ type: 'input_audio_buffer.speech_started', message: {} }),
  final: (peer, _, transcript) => peer.serverSendJson({ type: transcription + 'completed', message: { transcript } }),
  reply: peer => peer.serverSendJson({ type: 'response.created', message: {} }),
  done: peer => peer.serverSendJson({ type: 'response.done', message: {} }),
  audio: (peer, _, delta) => peer.serverSendJson({ type: 'response.output_audio.delta', message: { delta } }),
  interrupt: 'cancel', resume: durationLimit,
  tools: {
    kind: 'client',
    invoke: (peer, delegation_id, _, args) => peer.serverSendJson({
      type: 'conversation.delegation.created', message: { delegation_id, arguments: args },
    }),
    terminal: (delegation_id, text) => ({ type: 'conversation.item.create', message: expect.objectContaining({
      item: expect.objectContaining({ role: 'delegation_output', delegation_id, content: [{ type: 'input_text', text }] }),
    }) }),
  },
}

const seed: Wire = {
  outputRate: 24000, microphone: append,
  handshake: (peer, p) => {
    if (p.type === 'session.create') queueMicrotask(() => peer.serverSendJson({ type: 'session.created' }))
    if (p.type === 'session.close') queueMicrotask(() => peer.serverSendJson({ type: 'session.closed' }))
  },
  begin: (peer, item_id) => peer.serverSendJson({ type: transcription + 'started', item_id }),
  final: (peer, item_id, text) => peer.serverSendJson({ type: transcription + 'completed', item_id, text }),
  reply: (peer, response_id) => peer.serverSendJson({ type: 'response.created', response_id }),
  done: (peer, response_id) => peer.serverSendJson({ type: 'response.done', response_id }),
  audio: realtime.audio, interrupt: 'cancel',
  tools: {
    kind: 'native', marks: true,
    invoke: (peer, call_id, name, args) => peer.serverSendJson({ type: 'response.function_call_arguments.done',
      items: [{ call_id, name, arguments: JSON.stringify(args) }] }),
    batch: (peer, calls) => peer.serverSendJson({ type: 'response.function_call_arguments.done',
      items: calls.map(({ id, name, args }) => ({ call_id: id, name, arguments: JSON.stringify(args) })) }),
    output: (call_id, ok) => ({ type: 'conversation.item.create', items: [
      { role: 'tool', call_id, content: [{ type: 'input_text', text: expect.stringContaining('"ok":' + ok) }] },
    ] }),
  },
}

const local: LiveProviderFixture = {
  ...realtime, provider: 'local-8000', model: 'custom-duplex', inputRate: 16000, outputRate: 22050,
  config: () => ({ activeMode: 'api', providers: { 'local-8000': {
    baseUrl: 'http://127.0.0.1:8000/v1', localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'live',
      generationModels: { 'custom-duplex': { kind: 'live', enabled: true } } },
  } }, voiceSettings: { live: { execution: 'local-8000', channelId: 'local-8000', localRoutes: {
    'local-8000': { model: 'custom-duplex', protocol: 'duplex', video: true },
  } } } }),
  setup: { type: 'session.update', session: { model: 'custom-duplex', turn_detection: null } },
  handshake: (peer, p) => {
    if (p.type === 'session.update') peer.serverSendJson({ type: 'session.created', session: {
      audio: { output: { format: { type: 'audio/pcm', rate: 22050 } } }, capabilities: { supports_tools: false },
    } })
  },
  image: frame => ({ type: 'input_audio_buffer.append', video_frames: [frame] }),
  tools: { kind: 'transcript' },
}

const providers = [openai, google, vertex, duplex, meta, local]
for (const provider of ['qwen', 'xai', 'doubao_voice'] as const) {
  for (const { id: model, video, protocol } of realtimeModels[provider]) {
    if (protocol === 'qwen-live') {
      providers.push({
        provider, model, inputRate: 16000, outputRate: 24000, image: false, interrupt: 'continuous',
        config: () => ({ activeMode: 'api', providers: { qwen: {
          apiKey: 'fixture', baseUrl: 'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        } } }),
        opened: peer => peer.serverSendJson({ type: 'session.created' }),
        handshake: (peer, packet) => {
          updated(peer, packet)
          if (packet.type === 'session.close') peer.serverSendJson({ type: 'session.closed', reason: 'close_requested' })
        },
        setup: { type: 'session.update', session: { voice: 'zhixia', delegation: { type: 'client' } } },
        microphone: audio => ({ type: 'session.input_audio.append', audio }),
        begin: () => {},
        final: (peer, id, delta) => peer.serverSendJson({ type: 'session.input_transcript.delta', delta,
          event_id: id, start_ms: id === 'input-1' ? 200 : 100 }),
        audio: (peer, _, delta) => peer.serverSendJson({ type: 'session.output_audio.delta', delta }),
        tools: {
          kind: 'client',
          invoke: (peer, delegation_id, _, args) => peer.serverSendJson({
            type: args.delivery === 'steer' ? 'session.delegation.update' : 'session.delegation.created',
            ...(args.delivery === 'steer' && { target_delegation_id: 'tool-0' }),
            delegation_id, summary: args.request, offset_ms: args.delivery === 'steer' ? 220 : 120,
          }),
          terminal: (delegation_id, content) => ({ type: 'session.commentary.append', delegation_id, content }),
        },
      })
      continue
    }
    const qwen = provider === 'qwen'
    const workspace = protocol === 'qwen-omni-workspace'
    const host = workspace ? 'ws-test.cn-beijing.maas.aliyuncs.com' : 'dashscope.aliyuncs.com'
    providers.push({
      ...(provider === 'doubao_voice' ? seed : realtime), provider, model,
      inputRate: provider === 'xai' ? 24000 : 16000,
      config: () => ({ activeMode: 'api', providers: { [provider]: {
        apiKey: 'fixture', ...(qwen && { baseUrl: 'https://' + host + '/compatible-mode/v1' }),
      } } }),
      setup: { type: provider === 'doubao_voice' ? 'session.create' : 'session.update',
        ...(qwen && { session: workspace ? { audio: { output: { voice: 'Tina' } } } : { voice: video ? 'Tina' : 'longanqian_v3.1' } }) },
      image: video && image,
      ...(qwen && {
        opened: peer => {
          expect(peer.sent).toEqual([])
          peer.serverSendJson({ type: 'session.created' })
        },
        audio: (peer, response_id, delta) => peer.serverSendJson({ type: 'response.audio.delta', response_id, delta }),
      }),
    })
  }
}

it('registers every built-in live provider with the shared scenarios', () => {
  expect(new Set(providers.map(f => f.provider).filter(p => p !== local.provider))).toEqual(new Set(LIVE_VOICE_PROVIDER_IDS))
})
for (const fixture of providers) defineLiveVoiceProviderContract(fixture)
