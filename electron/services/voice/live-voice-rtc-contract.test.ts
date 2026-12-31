// SPDX-License-Identifier: MPL-2.0
import { expect, vi } from 'vitest'
import { createGoogleLiveConfig, createOpenAiLiveConfig } from './test-support/live-voice-harness'
import { defineLiveVoiceRtcContract } from './test-support/live-voice-rtc.contract'

defineLiveVoiceRtcContract({
  provider: 'openai',
  model: 'gpt-live-1.2',
  config: apiKey => createOpenAiLiveConfig({ apiKey, openaiModel: 'gpt-live-1.2' }),
  signaling: (answer, key) => async (url, init) => {
    expect(String(url)).toBe('https://api.openai.com/v1/live/sessions')
    expect(init).toMatchObject({ redirect: 'error', method: 'POST' })
    const headers = new Headers(init?.headers)
    expect(headers.get('Authorization')).toBe('Bearer ' + key)
    expect(headers.has('x-goog-api-key')).toBe(false)
    expect(String(init?.body)).not.toContain(key)
    const body: unknown = JSON.parse(String(init?.body))
    expect(body).toMatchObject({
      session: { model: 'gpt-live-1.2', delegation: { type: 'client' }, store: false },
      transport: { type: 'webrtc', sdp: expect.stringContaining('m=audio') },
    })
    if (!init?.signal) throw new Error('OpenAI signaling must be cancellable')
    return Response.json({ transport: { sdp: await answer(init.signal) } })
  },
  ready: { type: 'rtc', event: { type: 'session.started' } },
  caption: delta => [{ type: 'session.input_transcript.delta', delta }],
  delegate: (id, request) => ({
    type: 'session.delegation.created',
    delegation: { id, target: 'client', arguments: JSON.stringify({ request }) },
  }),
  receipt: id => ({ type: 'session.commentary.append', delegation_id: id }),
})

defineLiveVoiceRtcContract({
  provider: 'google',
  model: 'gemini-live-duplex-1',
  config(apiKey) {
    const googleModel = 'gemini-live-duplex-1'
    const config = createGoogleLiveConfig({ apiKey, googleModel })
    config.providers.google!.modelAllowlist = [googleModel]
    return config
  },
  setup() {
    const saved = Object.getOwnPropertyDescriptor(process, 'defaultApp')
    Object.defineProperty(process, 'defaultApp', { configurable: true, value: true })
    vi.stubEnv('HBS_GEMINI_DUPLEX_TRANSPORT', 'webrtc')
    return () => {
      if (saved) Object.defineProperty(process, 'defaultApp', saved)
      else Reflect.deleteProperty(process, 'defaultApp')
      vi.unstubAllEnvs()
    }
  },
  signaling: (answer, key) => async (url, init) => {
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions'
    expect(init).toMatchObject({ redirect: 'error', method: 'POST' })
    const headers = new Headers(init?.headers)
    expect(headers.get('x-goog-api-key')).toBe(key)
    expect(headers.has('Authorization')).toBe(false)
    expect(String(init?.body)).not.toContain(key)
    if (!init?.signal) throw new Error('Gemini signaling must be cancellable')
    const body: unknown = JSON.parse(String(init?.body))
    if (String(url) === endpoint) {
      expect(body).toMatchObject({ model: 'gemini-live-duplex-1', store: false })
      return Response.json({ id: 'fixture' })
    }
    expect(String(url)).toBe(endpoint + '/fixture:webrtc')
    expect(body).toMatchObject({ offer_sdp: expect.stringContaining('m=audio') })
    const sdp = await answer(init.signal)
    return Response.json({ answer_sdp: sdp })
  },
  ready: { type: 'rtc-open' },
  caption: text => [
    { event_type: 'output.transcript.start', transcript_id: 'user', source: 'user' },
    { event_type: 'output.transcript.delta', transcript_id: 'user', text },
    { event_type: 'output.transcript.stop', transcript_id: 'user' },
  ],
  delegate: (call_id, request) => ({
    event_type: 'function_call', call_id, name: 'delegate_to_session_agent', arguments: { request },
  }),
  receipt: call_id => ({ event_type: 'function_result', call_id, is_error: false, result: { delivery: 'started' } }),
})
