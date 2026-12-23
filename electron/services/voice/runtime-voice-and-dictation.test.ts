// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import { resolveDictationPolicy, type DictationPolicy } from '@shared/contracts/dictationPolicy'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { BUILTIN_REGEX_RULE_PACKS } from '@shared/regex'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

const voiceHarness = vi.hoisted(() => ({
  baseDir: '',
  pluginModalitySubmit: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => voiceHarness.baseDir || path.resolve('.tmp/test-artifacts'),
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async (v: string) => Buffer.from(v, 'utf8'),
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString('utf8'), shouldReEncrypt: false }),
  },
}).electronMock)

vi.mock('../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => {
    if (!voiceHarness.baseDir) {
      throw new Error('Test app storage has not been initialized')
    }
    return voiceHarness.baseDir
  },
}))

vi.mock('../config/regex-rules-settings', () => ({
  resolveHostEffectiveRegexPacks: () => BUILTIN_REGEX_RULE_PACKS,
}))

vi.mock('../extensions/extension-modality-provider', () => ({
  callModalityProvider: async (input: { beforeSubmit: () => void; args: unknown }) => {
    input.beforeSubmit()
    voiceHarness.pluginModalitySubmit(input.args)
    return { ok: true, text: '结果' }
  },
}))

import {
  getConfigPath,
  loadModalitySettings,
  saveModalitySettings,
  type AppConfig,
} from '../config/config-store'
import { prepareModalitySettingsUpdate, toModalitySettingsSnapshotDto } from '../config/modality-settings'
import { closeDatabase, initDatabase, trashSession } from '../persistence/database/app-database'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import {
  predictionDependencies,
  type InstructionPredictionDependencies,
} from '../prediction/instruction-prediction-service'
import { shouldCaptureStyleSignal } from '../prediction/instruction-prediction-store'
import { deleteSessionCompletely } from '../session-operations/session-deletion'
import { createDictationRecordingStore } from './dictation-recording-store'
import { reviewSpeech } from './dictation-review'
import { dictationLocation, dictationVocabulary } from './dictation-terms'
import { fixedSpelling, reviewedText, reviewEvidence } from './dictation-text'
import {
  createLiveVoiceRecordingStore,
  getDefaultLiveVoiceRecordingStore,
  resetDefaultLiveVoiceRecordingStoreForTests,
} from './live-voice-recording-store'
import {
  buildOrderedVoiceChannelCandidates,
  isWavBuffer,
  synthesizeSpeech,
  transcribeSpeech,
  wrapPcm16AsWav,
  type ConnectVoiceWebSocket,
} from './runtime-voice-service'
import { createTtsAudioCache } from './tts-audio-cache'

const SAMPLE_WAV_BYTES = wrapPcm16AsWav(Buffer.alloc(3200, 0x12), 16_000, 1)
const SAMPLE_WAV_BASE64 = SAMPLE_WAV_BYTES.toString('base64')

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { activeMode: 'api', providers: {}, ...overrides } as AppConfig
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function wavResponse(bytes: Buffer = SAMPLE_WAV_BYTES): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'Content-Type': 'audio/wav' },
  })
}

function interactionsAudioPayload(bytes: Buffer = SAMPLE_WAV_BYTES) {
  return {
    steps: [{
      type: 'model_output',
      content: [{ type: 'audio', mime_type: 'audio/wav', data: bytes.toString('base64') }],
    }],
  }
}

function candidatesTextPayload(text: string) {
  return { candidates: [{ content: { parts: [{ text }] } }] }
}

function candidatesAudioPayload(mimeType: string, bytes: Buffer) {
  return { candidates: [{ content: { parts: [{ inlineData: { mimeType, data: bytes.toString('base64') } }] } }] }
}

describe('runtime-voice-service (STT, TTS, caching, and channel routing)', () => {
  let runDir = ''

  beforeEach(() => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    runDir = mkdtempSync(path.join(ARTIFACT_ROOT, 'runtime-voice-'))
    voiceHarness.baseDir = runDir
  })

  afterEach(async () => {
    voiceHarness.baseDir = ''
    if (runDir) await rm(runDir, { recursive: true, force: true })
  })

  it('honors exact voice channel IDs even if the account has multiple Google channels', () => {
    for (const preferredChannelId of ['google', 'google-vertex']) {
      expect(buildOrderedVoiceChannelCandidates({ preferredChannelId, execution: 'google' })).toEqual([preferredChannelId])
      expect(buildOrderedVoiceChannelCandidates({ preferredChannelId, execution: 'auto', activeApiProvider: 'openai' })).toEqual([preferredChannelId])
    }
  })

  it('uses a qualified voice only for unbound TTS and never to override a fixed channel', async () => {
    const config = makeTestConfig({
      voiceSettings: { textToSpeech: { execution: 'auto' } },
      providers: {
        google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'google-test' },
        openai: { baseUrl: 'https://api.openai.com/v1', apiKey: 'openai-test' },
      },
    })
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(interactionsAudioPayload()))
    const connectWebSocket = vi.fn(() => { throw new Error('Unexpected OpenAI socket') })
    const request = { voice: 'hbs-voice/google/Leda', text: '早上好' }
    const ttsCache = createTtsAudioCache({ resolveCacheDir: () => path.join(runDir, 'qualified-cache') })

    expect(await synthesizeSpeech(request, { configSnapshot: config, fetchImpl, connectWebSocket, ttsCache }))
      .toMatchObject({ ok: true, provider: 'google', voice: 'Leda' })

    fetchImpl.mockImplementation(async () => new Response('unavailable', { status: 503 }))
    const failedCache = createTtsAudioCache({ resolveCacheDir: () => path.join(runDir, 'qualified-fail') })
    expect(await synthesizeSpeech(request, { configSnapshot: config, fetchImpl, connectWebSocket, ttsCache: failedCache }))
      .toMatchObject({ ok: false })
    expect(connectWebSocket).not.toHaveBeenCalled()

    await synthesizeSpeech({ ...request, provider: 'openai' }, { configSnapshot: config, fetchImpl, connectWebSocket, ttsCache: failedCache })
    expect(connectWebSocket).toHaveBeenCalledOnce()

    const fixed = { ...config, voiceSettings: { textToSpeech: { channelId: 'openai', execution: 'openai' as const } } }
    const before = fetchImpl.mock.calls.length
    await synthesizeSpeech(request, { configSnapshot: fixed, connectWebSocket, fetchImpl, ttsCache: failedCache })
    expect(connectWebSocket).toHaveBeenCalledTimes(2)
    expect(fetchImpl).toHaveBeenCalledTimes(before)
    const readSessionMetadata = () => ({ preferredApiProvider: 'google' })
    await synthesizeSpeech({ ...request, sessionId: 'switch', sessionAgentRoute: { apiProvider: 'openai' } },
      { configSnapshot: config, readSessionMetadata, connectWebSocket, fetchImpl, ttsCache: failedCache })
    expect(connectWebSocket).toHaveBeenCalledTimes(3)
    expect(fetchImpl).toHaveBeenCalledTimes(before)

    // With the selected family unconfigured, fall back to a capable channel's own voice.
    fetchImpl.mockImplementation(async () => jsonResponse(interactionsAudioPayload()))
    expect(await synthesizeSpeech({ voice: 'hbs-voice/openai/ash', text: '好的' }, {
      configSnapshot: { ...config, providers: { google: config.providers.google! } },
      fetchImpl,
      connectWebSocket,
      ttsCache: failedCache,
    })).toMatchObject({ ok: true, provider: 'google', voice: 'Kore' })
  })

  it.each(['global', 'us-central1'])('rejects Vertex Transcribe 1 on %s before upload and keeps video routing independent', async location => {
    const fetchImpl = vi.fn(async () => jsonResponse(candidatesTextPayload('video')))
    const configSnapshot = makeTestConfig({ providers: {
      'google-vertex': { apiKey: 'AQ.vertex', baseUrl: googleVertexBaseUrl('hbs-test', location) },
      google: { apiKey: 'AIza-studio' },
    } })
    const request = { channelId: 'google-vertex', audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }
    for (const model of [undefined, 'google/gemini-transcribe-1', 'models/gemini-transcribe-live-1']) {
      expect(await transcribeSpeech({ ...request, model }, { configSnapshot, fetchImpl })).toMatchObject({
        ok: false, reasonCode: 'voice_stt_vertex_location_unsupported', error: expect.stringMatching(/us.*eu/u),
      })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await transcribeSpeech({ ...request, mimeType: 'video/mp4' }, { configSnapshot, fetchImpl }))
      .toMatchObject({ ok: true, channelId: 'google-vertex', model: 'gemini-4-carbon' })
  })

  it('applies a chat speech route to the outbound request and leaves other chats on their defaults', async () => {
    const configSnapshot = makeTestConfig({ providers: { openai: { apiKey: 'sk-unit-test' } },
      voiceSettings: { speechToText: { execution: 'off' }, textToSpeech: { execution: 'openai' } } })
    const fetchImpl = vi.fn(async () => jsonResponse({ text: 'ok' }))
    const deps = { configSnapshot, fetchImpl, readSessionMetadata: (id: string) => id === 'one'
      ? { speechToTextRoute: { channelId: 'openai', model: 'gpt-4o-mini-transcribe' }, textToSpeechRoute: 'off' } : {} }
    const request = { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }
    expect(await transcribeSpeech({ ...request, sessionId: 'one' }, deps)).toMatchObject({
      ok: true, channelId: 'openai', model: 'gpt-4o-mini-transcribe',
    })
    expect(await transcribeSpeech({ ...request, sessionId: 'two' }, deps)).toMatchObject({ reasonCode: 'speech_to_text_disabled' })
    expect(await synthesizeSpeech({ text: 'hello', sessionId: 'one' }, deps)).toMatchObject({ reasonCode: 'text_to_speech_disabled' })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('uses only eligible Vertex keys for STT and respects a fixed global key', async () => {
    const keys = ['global', 'eu'].map(id => ({
      id, name: id, enabled: true, apiKey: `AQ.${id}`, baseUrl: googleVertexBaseUrl('hbs-test', id),
    }))
    const configSnapshot = makeTestConfig({ providers: {
      'google-vertex': { apiKeys: keys, activeApiKeyId: 'global' },
    } })
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const wire = new Request(input, init)
      expect(wire.headers.get('x-goog-api-key')).toBe('AQ.eu')
      expect(wire.url).toContain('aiplatform.eu.rep.googleapis.com/v1beta1/projects/hbs-test/locations/eu/')
      return jsonResponse(candidatesTextPayload('ok'))
    })
    const request = { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }
    expect(await transcribeSpeech(request, { configSnapshot, fetchImpl }))
      .toMatchObject({ ok: false, reasonCode: 'voice_stt_vertex_location_unsupported' })
    expect(fetchImpl).not.toHaveBeenCalled()
    configSnapshot.providers['google-vertex']!.keyRotationMode = 'failover'
    expect(await transcribeSpeech(request, { configSnapshot, fetchImpl })).toMatchObject({ ok: true, text: 'ok' })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('prioritizes google-vertex over google in auto mode and surfaces HTTP 400 directly without swapping models', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      calls.push({
        url: req.url,
        headers: Object.fromEntries(req.headers.entries()),
        body: JSON.parse(await req.text()) as Record<string, unknown>,
      })
      return jsonResponse(candidatesTextPayload('来自 Google Vertex AI 的高精语音识别结果。'))
    })

    const vertexProvider = {
      apiKeys: [{
        id: 'vertex-key-1',
        name: 'Vertex Cloud Key',
        apiKey: 'AQ.vertex-bound-api-key',
        enabled: true,
        baseUrl: googleVertexBaseUrl('hbs-prod', 'us'),
      }],
    }
    const config = makeTestConfig({
      providers: {
        'google-vertex': vertexProvider,
        google: { apiKeys: [{ id: 'ai-studio-1', name: 'AI Studio', apiKey: 'AIzaSyTestStudioKey', enabled: true }] },
      },
    })

    const outcome = await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav', language: 'zh-CN' },
      { configSnapshot: config, fetchImpl: fetchMock as unknown as typeof fetch },
    )
    expect(outcome).toEqual({
      ok: true,
      text: '来自 Google Vertex AI 的高精语音识别结果。',
      provider: 'google',
      channelId: 'google-vertex',
      model: 'gemini-transcribe-1',
    })
    const expectedUrl = 'https://aiplatform.us.rep.googleapis.com/v1beta1/projects/hbs-prod/locations/us/publishers/google/models/gemini-transcribe-1:generateContent'
    expect(calls[0]?.url).toBe(expectedUrl)
    expect(calls[0]?.headers['x-goog-api-key']).toBe('AQ.vertex-bound-api-key')
    expect(calls[0]?.body).toEqual({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: SAMPLE_WAV_BASE64 } }] }],
      generationConfig: { audioTranscriptionConfig: { languageCodes: ['cmn-Hans-CN'] } },
    })

    const badReqUrls: string[] = []
    const badReqFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      badReqUrls.push(new Request(input, init).url)
      return jsonResponse({ error: { message: 'Invalid audio parameter for gemini-transcribe-1' } }, 400)
    })
    const failed400 = await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' },
      { configSnapshot: makeTestConfig({ providers: { 'google-vertex': vertexProvider } }), fetchImpl: badReqFetch as unknown as typeof fetch },
    )
    expect(failed400.ok).toBe(false)
    expect(failed400.error).toContain('Invalid audio parameter for gemini-transcribe-1')
    expect(badReqUrls).toEqual([expectedUrl])
  })

  it('synthesizes speech via google-vertex :generateContent, strips code fences, and wraps raw 24kHz PCM as WAV', async () => {
    const rawPcm = Buffer.alloc(4800, 0x05)
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      expect(req.url).toBe(
        'https://aiplatform.googleapis.com/v1beta1/projects/hbs-global/locations/global/publishers/google/models/gemini-3.8-flash-tts:generateContent',
      )
      const body = JSON.parse(await req.text()) as Record<string, unknown>
      expect(JSON.stringify(body)).toContain('代码片段已略过')
      expect(JSON.stringify(body)).not.toContain('PRIVATE_CODE')
      expect(body).toMatchObject({
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
        },
      })
      return jsonResponse(candidatesAudioPayload('audio/L16;codec=pcm;rate=24000', rawPcm))
    })

    const config = makeTestConfig({
      providers: {
        'google-vertex': {
          baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-global/locations/global/endpoints/openapi',
          apiKeys: [{ id: 'vk-1', name: 'Vertex', apiKey: 'AQ.vertex-key', enabled: true }],
        },
      },
    })
    const result = await synthesizeSpeech(
      { text: '**你好**，欢迎使用 [鸿宝书](https://example.com)！\n```ts\nPRIVATE_CODE\n```' },
      { configSnapshot: config, fetchImpl: fetchMock as unknown as typeof fetch },
    )
    expect(result).toMatchObject({ ok: true, channelId: 'google-vertex', provider: 'google', mimeType: 'audio/wav' })
    const wav = Buffer.from(result.audioBase64 ?? '', 'base64')
    expect(isWavBuffer(wav)).toBe(true)
    expect(wav.readUInt32LE(24)).toBe(24_000)
    expect(wav.length).toBe(44 + rawPcm.length)
  })

  it('routes MiMo WAV and MP3 recognition and preset speech separately from chat and live', async () => {
    const configSnapshot = makeTestConfig({ providers: { xiaomi_mimo: { apiKey: 'mimo-test' } } })
    const bodies: Record<string, unknown>[] = []
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.xiaomimimo.com/v1/chat/completions')
      expect(new Headers(init?.headers).get('api-key')).toBe('mimo-test')
      expect(init?.redirect).toBe('error')
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      return jsonResponse({ choices: [{ finish_reason: 'stop', message: body.model === 'mimo-v2.5-asr'
        ? { content: '  你好  ' } : { audio: { data: SAMPLE_WAV_BASE64 } } }] })
    })
    const deps = { configSnapshot, fetchImpl: fetchImpl as typeof fetch, readSessionMetadata: () => ({ preferredApiProvider: 'xiaomi_mimo' }) }
    for (const mimeType of ['audio/wav', 'audio/mpeg']) {
      const audioBase64 = mimeType === 'audio/wav' ? SAMPLE_WAV_BASE64 : Buffer.from('ID3fixture').toString('base64')
      const result = await transcribeSpeech({ sessionId: 'm', audioBase64, mimeType, language: 'zh-CN' }, deps)
      expect(result).toMatchObject({ ok: true, provider: 'xiaomi_mimo', text: '你好', model: 'mimo-v2.5-asr' })
      expect(bodies.at(-1)).toMatchObject({ asr_options: { language: 'zh' }, messages: [{ role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: 'data:' + mimeType + ';base64,' + audioBase64 } }] }] })
    }
    expect(await synthesizeSpeech({ sessionId: 'm', text: '你好' }, deps)).toMatchObject({
      ok: true, provider: 'xiaomi_mimo', model: 'mimo-v2.5-tts', audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav',
    })
    expect(bodies.at(-1)).toMatchObject({ messages: [{ role: 'assistant', content: '你好' }], audio: { format: 'wav', voice: 'mimo_default' } })
    expect(await transcribeSpeech({ sessionId: 'm', audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/webm' }, deps))
      .toMatchObject({ ok: false, reasonCode: 'mimo_asr_format_unsupported' })
    expect(await synthesizeSpeech({ provider: 'xiaomi_mimo', model: 'mimo-v2.5-tts-voiceclone', text: 'test' }, deps)).toMatchObject({ ok: false })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it.each(['minimax.cn', 'minimax.io', 'minimaxi.com'])('uses the selected MiniMax host %s for T2A and rejects provider errors inside HTTP 200', async host => {
    const configSnapshot = makeTestConfig({ providers: { minimax: { apiKey: 'mm-test', baseUrl: 'https://api.' + host + '/anthropic' } },
      voiceSettings: { textToSpeech: { execution: 'minimax', minimaxModel: 'speech-2.8-hd', minimaxVoice: 'male-qn-qingse' } } })
    const mp3 = Buffer.from('ID3fixture')
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.' + host + '/v1/t2a_v2')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer mm-test')
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'speech-2.8-hd', voice_setting: { voice_id: 'male-qn-qingse' }, output_format: 'hex' })
      return jsonResponse({ base_resp: { status_code: 0 }, data: { audio: mp3.toString('hex'), status: 2 } })
    })
    const deps = { configSnapshot, fetchImpl: fetchImpl as typeof fetch }
    expect(await synthesizeSpeech({ text: '试读' }, deps)).toMatchObject({
      ok: true, provider: 'minimax', mimeType: 'audio/mpeg', audioBase64: mp3.toString('base64'), model: 'speech-2.8-hd',
    })
    fetchImpl.mockResolvedValueOnce(jsonResponse({ base_resp: { status_code: 1004, status_msg: 'mm-test' } }))
    expect(await synthesizeSpeech({ text: '试读' }, deps)).toMatchObject({ ok: false, error: 'MiniMax 语音合成失败 (1004)' })
    configSnapshot.providers.minimax!.baseUrl = 'https://api.minimax.io.invalid/v1'
    expect(await synthesizeSpeech({ text: '试读' }, deps)).toMatchObject({ ok: false })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('supports DeepSeek /v1/tools/asr & /v1/tools/tts, OpenAI gpt-transcribe & GA Realtime TTS, and off routing blocks', async () => {
    const deepseekFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer sk-deepseek-official')
      if (url === 'https://api.deepseek.com/v1/tools/asr') {
        expect(init?.body).toBeInstanceOf(FormData)
        return jsonResponse({ request_id: 'req-asr-1', text: 'DeepSeek 语音识别测试通过', duration_ms: 1850 })
      }
      if (url === 'https://api.deepseek.com/v1/tools/tts') {
        expect(JSON.parse(String(init?.body))).toEqual({
          text: '请朗读这段回复。',
          voice_id: 'tide',
          format: 'wav',
          filter_markdown: true,
        })
        return wavResponse()
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const dsConfig = makeTestConfig({
      providers: { deepseek: { apiKeys: [{ id: 'ds-1', name: 'DeepSeek', apiKey: 'sk-deepseek-official', enabled: true }] } },
      voiceSettings: {
        speechToText: { execution: 'deepseek' },
        textToSpeech: { execution: 'deepseek', deepseekVoice: 'tide' },
      },
    })
    expect(await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' },
      { configSnapshot: dsConfig, fetchImpl: deepseekFetch as unknown as typeof fetch },
    )).toEqual({
      ok: true,
      text: 'DeepSeek 语音识别测试通过',
      provider: 'deepseek',
      channelId: 'deepseek',
      model: 'deepseek-asr',
      durationMs: 1850,
    })
    expect(await synthesizeSpeech(
      { text: '请朗读这段回复。' },
      { configSnapshot: dsConfig, fetchImpl: deepseekFetch as unknown as typeof fetch },
    )).toMatchObject({ ok: true, channelId: 'deepseek', voice: 'tide', mimeType: 'audio/wav' })

    const openaiFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      expect(url).toBe('https://api.openai.com/v1/audio/transcriptions')
      expect((init?.body as FormData).get('model')).toBe('gpt-transcribe')
      return jsonResponse({ text: 'Hello from OpenAI GPT Transcribe' })
    })
    const sentFrames: Array<Record<string, unknown>> = []
    let capturedHeaders: Readonly<Record<string, string>> = {}
    let capturedUrl = ''
    const mockConnectWebSocket: ConnectVoiceWebSocket = (url, headers, observer) => {
      capturedUrl = url
      capturedHeaders = headers
      queueMicrotask(() => observer.opened())
      return {
        send: (data) => {
          const parsed = JSON.parse(data) as Record<string, unknown>
          sentFrames.push(parsed)
          if (parsed.type === 'response.create') {
            queueMicrotask(() => {
              observer.message(JSON.stringify({
                type: 'response.output_audio.delta',
                delta: Buffer.alloc(2400, 0x11).toString('base64'),
              }))
              observer.message(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }))
            })
          }
        },
        close: () => {},
      }
    }
    const openaiConfig = makeTestConfig({
      providers: { openai: { apiKeys: [{ id: 'oa-1', name: 'OpenAI', apiKey: 'sk-proj-openai-test', enabled: true }] } },
      voiceSettings: {
        speechToText: { execution: 'openai' },
        textToSpeech: { execution: 'openai', openaiModel: 'gpt-realtime-2.1-mini', openaiVoice: 'marin' },
      },
    })
    expect(await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' },
      { configSnapshot: openaiConfig, fetchImpl: openaiFetch as unknown as typeof fetch },
    )).toEqual({
      ok: true,
      text: 'Hello from OpenAI GPT Transcribe',
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-transcribe',
    })
    const openaiTts = await synthesizeSpeech(
      { text: 'Read this aloud via OpenAI Realtime GA.' },
      { configSnapshot: openaiConfig, connectWebSocket: mockConnectWebSocket },
    )
    expect(openaiTts).toMatchObject({ ok: true, channelId: 'openai', model: 'gpt-realtime-2.1-mini', voice: 'marin' })
    expect(capturedUrl).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini')
    expect(capturedHeaders).toEqual({ Authorization: 'Bearer sk-proj-openai-test' })
    expect(capturedHeaders).not.toHaveProperty('OpenAI-Beta')
    expect(sentFrames[0]).toMatchObject({ type: 'session.update', session: { type: 'realtime', output_modalities: ['audio'] } })
    expect(isWavBuffer(Buffer.from(openaiTts.audioBase64 ?? '', 'base64'))).toBe(true)

    const offConfig = makeTestConfig({
      providers: dsConfig.providers,
      voiceSettings: { speechToText: { execution: 'off' }, textToSpeech: { execution: 'off' } },
    })
    expect(await transcribeSpeech({ audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }, { configSnapshot: offConfig }))
      .toMatchObject({ ok: false, reasonCode: 'speech_to_text_disabled' })
    expect(await synthesizeSpeech({ text: 'Should be blocked' }, { configSnapshot: offConfig }))
      .toMatchObject({ ok: false, reasonCode: 'text_to_speech_disabled' })
  })

  it('handles persistent vs memory TTS caching, voice invalidation, corruption recovery, truncated Realtime abort, and bad key pool fallback', async () => {
    const persistentDir = path.join(runDir, 'tts-persistent')
    const memoryDir = path.join(runDir, 'tts-memory')
    const truncDir = path.join(runDir, 'tts-trunc')
    await Promise.all([mkdir(persistentDir, { recursive: true }), mkdir(memoryDir, { recursive: true }), mkdir(truncDir, { recursive: true })])

    const fetchMock = vi.fn(async () => wavResponse())
    const dsProviders = {
      deepseek: { apiKeys: [{ id: 'ds-1', name: 'DeepSeek', apiKey: 'sk-deepseek-official', enabled: true }] },
    }
    const baseConfig = makeTestConfig({
      providers: dsProviders,
      voiceSettings: { textToSpeech: { execution: 'deepseek', deepseekVoice: 'stella' } },
    })

    const cache1 = createTtsAudioCache({ resolveCacheDir: () => persistentDir })
    const first = await synthesizeSpeech({ text: '这条回复只需要合成一次。' }, { configSnapshot: baseConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: cache1 })
    expect(first.ok && first.cached === undefined).toBe(true)
    const second = await synthesizeSpeech({ text: '这条回复只需要合成一次。' }, { configSnapshot: baseConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: cache1 })
    expect(second).toMatchObject({ ok: true, cached: true, audioBase64: first.audioBase64 })

    const cacheAfterRestart = createTtsAudioCache({ resolveCacheDir: () => persistentDir })
    const third = await synthesizeSpeech({ text: '这条回复只需要合成一次。' }, { configSnapshot: baseConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: cacheAfterRestart })
    expect(third).toMatchObject({ ok: true, cached: true, audioBase64: first.audioBase64 })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const switchedVoice = makeTestConfig({
      providers: dsProviders,
      voiceSettings: { textToSpeech: { execution: 'deepseek', deepseekVoice: 'tide' } },
    })
    const fourth = await synthesizeSpeech({ text: '这条回复只需要合成一次。' }, { configSnapshot: switchedVoice, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: cacheAfterRestart })
    expect(fourth).toMatchObject({ ok: true, voice: 'tide' })
    expect(fourth.cached).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const binFiles = (await readdir(persistentDir)).filter((file) => file.endsWith('.bin'))
    expect(binFiles.length).toBeGreaterThanOrEqual(2)
    for (const binFile of binFiles) {
      await writeFile(path.join(persistentDir, binFile), Buffer.from('corrupted'))
    }
    const recovered = await synthesizeSpeech(
      { text: '这条回复只需要合成一次。' },
      { configSnapshot: baseConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: createTtsAudioCache({ resolveCacheDir: () => persistentDir }) },
    )
    expect(recovered.ok && recovered.cached === undefined).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Memory mode stays in RAM only
    const memConfig = makeTestConfig({
      providers: dsProviders,
      voiceSettings: { textToSpeech: { execution: 'deepseek', deepseekVoice: 'stella', cacheMode: 'memory' } },
    })
    const memCache = createTtsAudioCache({ resolveCacheDir: () => memoryDir })
    const memFirst = await synthesizeSpeech({ text: '仅内存缓存朗读测试。' }, { configSnapshot: memConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: memCache })
    expect(memFirst.ok && memFirst.cached === undefined).toBe(true)
    expect(await readdir(memoryDir)).toEqual([])
    expect((await synthesizeSpeech({ text: '仅内存缓存朗读测试。' }, { configSnapshot: memConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: memCache })).cached).toBe(true)
    expect((await synthesizeSpeech({ text: '仅内存缓存朗读测试。' }, { configSnapshot: memConfig, fetchImpl: fetchMock as unknown as typeof fetch, ttsCache: createTtsAudioCache({ resolveCacheDir: () => memoryDir }) })).cached).toBeUndefined()

    // Truncated OpenAI Realtime stream never populates persistent cache
    const disconnectBeforeDone: ConnectVoiceWebSocket = (_url, _headers, observer) => {
      queueMicrotask(() => observer.opened())
      return {
        send: (data) => {
          if ((JSON.parse(data) as Record<string, unknown>).type === 'response.create') {
            queueMicrotask(() => {
              observer.message(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(1600, 0x22).toString('base64') }))
              observer.closed(1006, 'Connection dropped mid-stream')
            })
          }
        },
        close: () => {},
      }
    }
    const openaiConfig = makeTestConfig({
      providers: { openai: { apiKeys: [{ id: 'oa-1', name: 'OpenAI', apiKey: 'sk-proj-openai-test', enabled: true }] } },
      voiceSettings: { textToSpeech: { execution: 'openai', openaiModel: 'gpt-realtime-2.1-mini', openaiVoice: 'marin', cacheMode: 'persistent' } },
    })
    const truncated = await synthesizeSpeech(
      { text: '这段语音中途断连，绝不能写入缓存。' },
      { configSnapshot: openaiConfig, connectWebSocket: disconnectBeforeDone, ttsCache: createTtsAudioCache({ resolveCacheDir: () => truncDir }) },
    )
    expect(truncated.ok).toBe(false)
    expect(await readdir(truncDir)).toEqual([])

    // Multi-key pool skips invalid Vertex baseUrl entry
    const usedKeys: string[] = []
    const poolFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      usedKeys.push(new Request(input, init).headers.get('x-goog-api-key') ?? '')
      return jsonResponse(candidatesTextPayload('跳过坏凭据成功'))
    })
    const poolConfig = makeTestConfig({
      providers: {
        'google-vertex': {
          apiKeys: [
            { id: 'bad-1', name: 'Broken', apiKey: 'AQ.broken-key', enabled: true, baseUrl: 'not-a-valid-url' },
            { id: 'good-2', name: 'Healthy', apiKey: 'AQ.healthy-key', enabled: true, baseUrl: googleVertexBaseUrl('hbs-prod', 'eu') },
          ],
        },
      },
    })
    expect(await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' },
      { configSnapshot: poolConfig, fetchImpl: poolFetch as unknown as typeof fetch },
    )).toMatchObject({ ok: true, text: '跳过坏凭据成功', channelId: 'google-vertex' })
    expect(usedKeys).toEqual(['AQ.healthy-key'])
  })

  it('injects language & vocabulary hints across OpenAI/Google Interactions, sends speechHints, and normalizes m4a/aac & live aliases', async () => {
    let capturedFormLanguage: string | null = null
    let capturedFormPrompt: string | null = null
    const openaiFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      capturedFormLanguage = form.get('language') as string | null
      capturedFormPrompt = form.get('prompt') as string | null
      return jsonResponse({ text: '鸿宝书 PromptEnvelope 与 Worktree 识别测试' })
    })
    const oaConfig = makeTestConfig({
      providers: { openai: { apiKeys: [{ id: 'oa-1', name: 'OpenAI', apiKey: 'sk-openai-official', enabled: true }] } },
      voiceSettings: {
        speechToText: { execution: 'openai', recognitionLanguage: 'zh-CN', vocabulary: ['鸿宝书', 'PromptEnvelope', 'Worktree'] },
      },
    })
    expect((await transcribeSpeech({ audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }, { configSnapshot: oaConfig, fetchImpl: openaiFetch as unknown as typeof fetch })).ok).toBe(true)
    expect(capturedFormLanguage).toBe('zh')
    expect(capturedFormPrompt).toBe('鸿宝书, PromptEnvelope, Worktree')

    const googleCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = []
    const googleFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      const body = JSON.parse(await req.text()) as Record<string, unknown>
      googleCalls.push({ url: req.url, headers: Object.fromEntries(req.headers.entries()), body })
      if (req.url.endsWith('/v1beta/interactions')) {
        return jsonResponse(body.response_format ? interactionsAudioPayload() : { output_text: '转写完成' })
      }
      if (req.url.includes('tts:generateContent')) {
        return jsonResponse(candidatesAudioPayload('audio/wav', SAMPLE_WAV_BYTES))
      }
      return jsonResponse(candidatesTextPayload('Gemini 4 Argon 转写通过'))
    })

    const googleConfig = makeTestConfig({
      providers: { google: { apiKeys: [{ id: 'g-1', name: 'Studio', apiKey: 'AIzaSyGoogleVoiceTest', enabled: true }] } },
      voiceSettings: {
        speechToText: { execution: 'google', googleModel: 'gemini-3.5-transcribe', recognitionLanguage: 'zh-CN', vocabulary: ['鸿宝书', 'PromptEnvelope'] },
        textToSpeech: { execution: 'google', googleModel: 'gemini-3.8-flash-tts', googleVoice: 'Kore', cacheMode: 'memory' },
      },
    })
    const googleStt = await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav', prompt: 'Worktree, Files API' },
      { configSnapshot: googleConfig, fetchImpl: googleFetch as unknown as typeof fetch },
    )
    expect(googleStt).toMatchObject({ ok: true, text: '转写完成', provider: 'google', channelId: 'google', model: 'gemini-3.5-transcribe' })
    expect(googleCalls[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
    expect(googleCalls[0]?.headers['api-revision']).toBe('2026-05-20')
    expect(googleCalls[0]?.body).toMatchObject({
      model: 'gemini-3.5-transcribe',
      store: false,
      generation_config: {
        transcription_config: { language_codes: ['cmn-Hans-CN'], custom_vocabulary: ['鸿宝书', 'PromptEnvelope'] },
      },
    })

    const studioTts = await synthesizeSpeech(
      { text: 'Have a wonderful day!' },
      {
        configSnapshot: googleConfig,
        fetchImpl: googleFetch as unknown as typeof fetch,
        speechHints: { language: 'en-US', styleHint: 'cheerful and warm', speed: 1.1 },
        ttsCache: createTtsAudioCache({ resolveCacheDir: () => path.join(runDir, 'unused-mem') }),
      },
    )
    expect(studioTts.ok).toBe(true)
    expect(googleCalls[1]?.headers['api-revision']).toBe('2026-05-20')
    expect(googleCalls[1]?.body).toMatchObject({
      model: 'gemini-3.8-flash-tts',
      store: false,
      input: [{
        type: 'user_input',
        content: [{
          type: 'text',
          text: 'Have a wonderful day!',
          annotations: [{ type: 'speech_metadata', style: 'Language: en-US\ncheerful and warm\nSpeaking speed: 1.1x' }],
        }],
      }],
    })

    const vertexConfig = makeTestConfig({
      providers: {
        'google-vertex': {
          baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-global/locations/global/endpoints/openapi',
          apiKeys: [{ id: 'v-1', name: 'Vertex', apiKey: 'AQ.vertex-tts-hint', enabled: true }],
        },
      },
    })
    expect((await synthesizeSpeech(
      { text: '欢迎使用鸿宝书。' },
      { configSnapshot: vertexConfig, fetchImpl: googleFetch as unknown as typeof fetch, speechHints: { styleHint: 'calm and clear' } },
    )).ok).toBe(true)
    expect(googleCalls[2]?.body).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: '欢迎使用鸿宝书。', speechMetadata: { style: 'calm and clear' } }] }],
    })

    const argonStt = await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav', model: 'gemini-4-argon' },
      { configSnapshot: googleConfig, fetchImpl: googleFetch as unknown as typeof fetch },
    )
    expect(argonStt.ok).toBe(true)
    expect(googleCalls[3]?.url).toContain('gemini-4-argon:generateContent')
    expect(googleCalls[3]?.body).not.toHaveProperty('generationConfig')

    const m4aStt = await transcribeSpeech(
      { audioBase64: Buffer.from('fake-m4a').toString('base64'), mimeType: 'audio/mp4', fileName: 'memo.m4a', model: 'gemini-3.5-transcribe-live' },
      { configSnapshot: googleConfig, fetchImpl: googleFetch as unknown as typeof fetch },
    )
    expect(m4aStt).toMatchObject({ ok: true, model: 'gemini-3.5-transcribe' })
    expect(googleCalls[4]?.body).toMatchObject({ model: 'gemini-3.5-transcribe', input: [{ type: 'audio', mime_type: 'audio/m4a' }] })

    const aacStt = await transcribeSpeech(
      { audioBase64: Buffer.from('fake-aac').toString('base64'), mimeType: 'application/octet-stream', fileName: 'clip.aac' },
      { configSnapshot: googleConfig, fetchImpl: googleFetch as unknown as typeof fetch },
    )
    expect(aacStt.ok).toBe(true)
    expect(googleCalls[5]?.body).toMatchObject({ input: [{ type: 'audio', mime_type: 'audio/aac' }] })

    const live1Stt = await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav', fileName: 'podcast.wav', model: 'gemini-transcribe-live-1' },
      { configSnapshot: googleConfig, fetchImpl: googleFetch as unknown as typeof fetch },
    )
    expect(live1Stt).toMatchObject({ ok: true, model: 'gemini-transcribe-1' })
    expect(googleCalls[6]?.body).toMatchObject({ model: 'gemini-transcribe-1', input: [{ type: 'audio', mime_type: 'audio/wav' }] })
  })

  it.each([
    ['gemini-4-hydrogen', undefined, undefined],
    ['gemini-4-hydrogen', false, { mode: 'OFF' }],
    ['gemini-3.8-flash', false, undefined],
  ] as const)('uses the Gemini channel cache-write choice on %s audio transcription (enabled=%s)', async (model, geminiCacheWritesEnabled, expected) => {
    const configSnapshot = makeTestConfig({ providers: { google: { apiKey: 'test', geminiCacheWritesEnabled } } })
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(candidatesTextPayload('hello')))
    const outcome = await transcribeSpeech(
      { audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav', model },
      { configSnapshot, fetchImpl },
    )
    expect(outcome).toMatchObject({ ok: true, model })
    expect((JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>).cacheControl).toEqual(expected)
  })

  it('routes unpinned video/mp4 to Gemini 4 Carbon multimodal STT and rejects video on pinned dedicated transcribe models', async () => {
    const seenCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      seenCalls.push({ url: req.url, body: JSON.parse(await req.text()) as Record<string, unknown> })
      return jsonResponse(candidatesTextPayload('视频语音转写结果'))
    })
    const config = makeTestConfig({
      providers: {
        google: { geminiCacheWritesEnabled: false, apiKeys: [{ id: 'g-1', name: 'Studio', apiKey: 'AIza-video-test', enabled: true }] },
      },
      voiceSettings: {
        speechToText: { execution: 'google', googleModel: 'gemini-3.5-transcribe', recognitionLanguage: 'es-ES' },
      },
    })
    const videoBase64 = Buffer.from('fake-mp4-video').toString('base64')

    expect(await transcribeSpeech(
      { audioBase64: videoBase64, mimeType: 'video/mp4', fileName: 'meeting.mp4' },
      { configSnapshot: config, fetchImpl: fetchMock as unknown as typeof fetch },
    )).toMatchObject({ ok: true, model: 'gemini-4-carbon', text: '视频语音转写结果' })
    expect(seenCalls[0]?.url).toContain('/models/gemini-4-carbon:generateContent')
    expect(seenCalls[0]?.body).toMatchObject({
      cacheControl: { mode: 'OFF' },
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'video/mp4' } }, { text: expect.any(String) }] }],
    })

    for (const pinnedModel of ['gemini-3.5-transcribe', 'gemini-transcribe-1']) {
      expect(await transcribeSpeech(
        { audioBase64: videoBase64, mimeType: 'video/mp4', fileName: 'meeting.mp4', model: pinnedModel },
        { configSnapshot: config, fetchImpl: fetchMock as unknown as typeof fetch },
      )).toMatchObject({ ok: false, reasonCode: 'voice_stt_video_model_unsupported' })
    }
    expect(seenCalls).toHaveLength(1)
  })

  it('does not send dictation or text to another provider when the new chat channel has no voice models', async () => {
    const configSnapshot = makeTestConfig({ providers: {
      google: { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: ['gemini-helium'] },
      openai: { apiKey: 'fixture' }, deepseek: { apiKey: 'fixture' },
    } })
    const fetchImpl = vi.fn()
    const deps = { configSnapshot, fetchImpl, readSessionMetadata: () => ({
      preferredApiProvider: 'google', speechToTextRoute: 'auto', textToSpeechRoute: 'auto',
    }) }
    expect(await transcribeSpeech({ sessionId: 'draft', audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }, deps))
      .toMatchObject({ ok: false })
    expect(await synthesizeSpeech({ sessionId: 'draft', text: '测试' }, deps)).toMatchObject({ ok: false })
    expect(await transcribeSpeech({ sessionAgentRoute: { apiProvider: 'google' },
      audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }, deps)).toMatchObject({ ok: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('ignores stale persisted STT/TTS models in auto mode while honoring pinned models on explicit channel selection', async () => {
    const requestedModels: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.includes('/v1beta/interactions')) {
        const body = JSON.parse(await req.text()) as Record<string, unknown>
        requestedModels.push(String(body.model ?? ''))
        return jsonResponse(body.response_format ? interactionsAudioPayload() : { output_text: 'auto stt ok' })
      }
      const match = /\/models\/([^:/]+):generateContent/u.exec(req.url)
      if (match?.[1]) requestedModels.push(match[1])
      return jsonResponse(candidatesAudioPayload('audio/L16;rate=24000', Buffer.alloc(64)))
    })

    const googleProviders = { google: { apiKeys: [{ id: 'g1', name: 'Studio', apiKey: 'AIza-voice', enabled: true }] } }
    const staleAutoConfig = makeTestConfig({
      providers: googleProviders,
      voiceSettings: {
        speechToText: { execution: 'auto', googleModel: 'gemini-3.5-transcribe' },
        textToSpeech: { execution: 'auto', googleModel: 'gemini-3.1-flash-tts-preview' },
      },
    })
    const pinnedConfig = makeTestConfig({
      providers: googleProviders,
      voiceSettings: {
        speechToText: { execution: 'google', googleModel: 'gemini-3.5-transcribe' },
        textToSpeech: { execution: 'google', googleModel: 'gemini-3.8-flash-lite-tts' },
      },
    })

    expect(await transcribeSpeech({ audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }, { configSnapshot: staleAutoConfig, fetchImpl: fetchMock as unknown as typeof fetch }))
      .toMatchObject({ ok: true, model: 'gemini-transcribe-1' })
    expect(await synthesizeSpeech({ text: '测试自动语音朗读' }, { configSnapshot: staleAutoConfig, fetchImpl: fetchMock as unknown as typeof fetch }))
      .toMatchObject({ ok: true, model: 'gemini-3.8-flash-tts' })
    expect(await transcribeSpeech({ audioBase64: SAMPLE_WAV_BASE64, mimeType: 'audio/wav' }, { configSnapshot: pinnedConfig, fetchImpl: fetchMock as unknown as typeof fetch }))
      .toMatchObject({ ok: true, model: 'gemini-3.5-transcribe' })
    expect(await synthesizeSpeech({ text: '测试手动固定模型' }, { configSnapshot: pinnedConfig, fetchImpl: fetchMock as unknown as typeof fetch }))
      .toMatchObject({ ok: true, model: 'gemini-3.8-flash-lite-tts' })
    expect(requestedModels).toEqual([
      'gemini-transcribe-1',
      'gemini-3.8-flash-tts',
      'gemini-3.5-transcribe',
      'gemini-3.8-flash-lite-tts',
    ])
  })
})

describe('LiveVoiceRecordingStore and modality config persistence', () => {
  afterEach(() => {
    resetDefaultLiveVoiceRecordingStoreForTests()
    voiceHarness.baseDir = ''
  })

  it.each(['persistent', 'memory'] as const)('serves ranged call videos without IPC audio, respects deletion and isolates segments in %s mode', async mode => {
    const { createWorkbenchMediaProtocolHandler } = await import('../workspace/media/workbench-media-protocol')
    const serve = createWorkbenchMediaProtocolHandler()
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const dir = mkdtempSync(path.join(ARTIFACT_ROOT, 'voice-video-'))
    try {
      const create = () => createLiveVoiceRecordingStore({ resolveBaseDir: () => dir })
      const store = create()
      const ids = { sessionId: 'video-sess', callId: 'video-call' }
      const segment = { ...ids, mode, index: 1, sourceKind: 'window', title: 'Board', mimeType: 'video/webm;codecs=vp9',
        startOffsetMs: 100, durationMs: 1500, bytes: new Uint8Array([10, 11, 12, 13]) }
      for (const bad of [{ index: '../' }, { index: -1 }, { mode: 'transcript_only' }, { mimeType: 'video/html' }]) {
        expect((await store.saveVideo({ ...segment, ...bad })).ok).toBe(false)
      }
      expect((await store.saveVideo(segment)).ok).toBe(true)
      expect(await store.load(ids)).toMatchObject({ found: true, hasAudio: false })
      await Promise.all([store.save({ ...ids, mode, mimeType: 'audio/webm', audioBase64: 'YWJj', spans: [] }),
        store.saveVideo({ ...segment, index: 2, sourceKind: 'camera' })])
      const reader = mode === 'memory' ? store : create()
      const result = await reader.load({ ...ids, includeAudio: false })
      expect(result.hasAudio).toBe(true)
      expect(result.audioBase64).toBeUndefined()
      expect(result.videoSegments?.map(item => item.index)).toEqual([1, 2])
      const url = result.videoSegments![0]!.url
      expect(url).toMatch(/^hbs-media:/u)
      const response = await serve(new Request(url, { headers: { Range: 'bytes=1-2' } }))
      expect(response.status).toBe(206)
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([11, 12])
      if (mode === 'memory') expect(await readdir(dir)).toEqual([])
      expect(await reader.delete(ids)).toBe(true)
      expect((await serve(new Request(url))).ok).toBe(false)
      expect((await reader.load(ids)).found).toBe(false)
      expect((await readdir(dir, { recursive: true })).some(file => file.endsWith('.bin'))).toBe(false)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('persists WebM audio + timeline spans atomically, supports metadata-only probes, and cleans up on permanent session deletion', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'live-voice-rec-store-'))
    voiceHarness.baseDir = runDirectory

    try {
      initDatabase()
      const session = createMainOwnedSession({ title: '语音录音持久化测试', provisional: false })
      const store = getDefaultLiveVoiceRecordingStore()
      const sampleBytes = Buffer.from('OpusWebmFakePayload-0123456789', 'utf8')

      const saved = await store.save({
        sessionId: session.id,
        callId: 'live-call-1',
        mimeType: 'audio/webm;codecs=opus',
        audioBase64: sampleBytes.toString('base64'),
        durationMs: 12_450,
        recordingScope: 'both',
        mode: 'persistent',
        spans: [
          { role: 'user', turnIndex: 0, startMs: 320, endMs: 2_100, text: '你好，听得到吗？', peaks: [18, 64, 125, -4, 42] },
          { role: 'assistant', turnIndex: 0, startMs: 2_450, endMs: 6_800, text: '听得很清楚！' },
        ],
      })
      expect(await store.preview(session.id, 'live-call-1')).toMatchObject({ url: expect.stringMatching(/^hbs-media:/u) })
      expect(saved).toMatchObject({ ok: true, byteLength: sampleBytes.byteLength })

      const coldStore = createLiveVoiceRecordingStore()
      const metaOnly = await coldStore.load({ sessionId: session.id, callId: 'live-call-1', includeAudio: false })
      expect(metaOnly).toEqual({
        ok: true,
        found: true,
        hasAudio: true,
        mimeType: 'audio/webm;codecs=opus',
        durationMs: 12_450,
        recordingScope: 'both',
        spans: [
          { role: 'user', turnIndex: 0, startMs: 320, endMs: 2_100, text: '你好，听得到吗？', peaks: [18, 64, 100, 0, 42] },
          { role: 'assistant', turnIndex: 0, startMs: 2_450, endMs: 6_800, text: '听得很清楚！' },
        ],
      })
      expect(metaOnly.audioBase64).toBeUndefined()

      const full = await coldStore.load({ sessionId: session.id, callId: 'live-call-1', includeAudio: true })
      expect(full.found).toBe(true)
      expect(Buffer.from(full.audioBase64!, 'base64').equals(sampleBytes)).toBe(true)

      const video = { sessionId: session.id, callId: 'live-call-1', mode: 'persistent', index: 1,
        sourceKind: 'camera', title: 'Camera', bytes: new Uint8Array([1, 2, 3]), mimeType: 'video/webm',
        durationMs: 1000, startOffsetMs: 120 }
      expect((await store.saveConfiguredVideo(video)).ok).toBe(false)
      saveModalitySettings({ voice: { live: { recordVideo: true, recordingMode: 'memory' } } })
      expect((await store.saveConfiguredVideo(video)).ok).toBe(false)
      saveModalitySettings({ voice: { live: { recordingMode: 'transcript_only' } } })
      expect((await store.saveConfiguredVideo({ ...video, mode: 'memory' })).ok).toBe(false)
      saveModalitySettings({ voice: { live: { recordingMode: 'persistent' } } })
      expect((await store.saveConfiguredVideo(video)).ok).toBe(true)
      expect((await coldStore.load({ ...video, includeAudio: false })).videoSegments).toHaveLength(1)

      trashSession(session.id)
      expect((await coldStore.load({ sessionId: session.id, callId: 'live-call-1', includeAudio: false })).found).toBe(true)

      await deleteSessionCompletely(session.id)
      await vi.waitFor(async () => {
        expect((await createLiveVoiceRecordingStore().load({ sessionId: session.id, callId: 'live-call-1' })).found).toBe(false)
      })
      expect((await store.saveConfiguredVideo(video)).ok).toBe(false)
      const cacheRoot = path.join(runDirectory, '.cache', 'voice-call-recordings')
      if (existsSync(cacheRoot)) {
        expect(readdirSync(cacheRoot)).toHaveLength(0)
      }
    } finally {
      await closeDatabase()
      await rm(runDirectory, { recursive: true, force: true })
    }
  })

  it('respects memory and transcript_only modes without disk writes and isolates memory preview by session', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'live-voice-rec-modes-'))
    voiceHarness.baseDir = runDirectory

    try {
      const store = createLiveVoiceRecordingStore()
      const audioBase64 = Buffer.from('MemoryOnlyAudio', 'utf8').toString('base64')

      expect(await store.save({
        sessionId: 'sess-mem',
        callId: 'call-no-audio',
        mimeType: 'audio/webm',
        audioBase64,
        durationMs: 4_000,
        recordingScope: 'both',
        mode: 'transcript_only',
        spans: [],
      })).toEqual({ ok: true, byteLength: 0 })
      expect((await store.load({ sessionId: 'sess-mem', callId: 'call-no-audio' })).found).toBe(false)

      const memoryRes = await store.save({
        sessionId: 'sess-mem',
        callId: 'call-ram',
        mimeType: 'audio/webm',
        audioBase64,
        durationMs: 5_200,
        recordingScope: 'assistant_only',
        mode: 'memory',
        spans: [{ role: 'assistant', turnIndex: 0, startMs: 100, endMs: 1_900 }],
      })
      expect(memoryRes.ok).toBe(true)
      expect(existsSync(path.join(runDirectory, '.cache', 'voice-call-recordings'))).toBe(false)
      expect(await store.preview('sess-mem', 'call-ram')).toEqual({
        mimeType: 'audio/webm',
        bytes: Uint8Array.from(Buffer.from('MemoryOnlyAudio', 'utf8')),
      })
      expect(await store.preview('other-session', 'call-ram')).toBeNull()

      expect(await store.load({ sessionId: 'sess-mem', callId: 'call-ram' })).toMatchObject({
        found: true,
        recordingScope: 'assistant_only',
      })
      expect((await createLiveVoiceRecordingStore().load({ sessionId: 'sess-mem', callId: 'call-ram' })).found).toBe(false)
    } finally {
      await rm(runDirectory, { recursive: true, force: true })
    }
  })

  it('persists transcriptMode, recordingScope, and recordingMode in config-store while preserving unknown fields', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'live-voice-cfg-'))
    voiceHarness.baseDir = runDirectory

    try {
      const cfgPath = getConfigPath()
      mkdirSync(path.dirname(cfgPath), { recursive: true })
      writeFileSync(
        cfgPath,
        JSON.stringify({
          activeMode: 'api',
          providers: {},
          voiceSettings: { live: { execution: 'auto', futureCustomFlag: 'keep-me' } },
        }),
        'utf8',
      )

      expect(loadModalitySettings().voice?.live).toMatchObject({
        transcriptMode: 'card',
        recordingScope: 'both',
        recordingMode: 'persistent', recordVideo: false,
      })
      expect(() => saveModalitySettings({ voice: { live: { recordVideo: 'true' as never } } })).toThrow('live_video_recording_invalid')

      expect(saveModalitySettings({
        voice: { live: { transcriptMode: 'bubbles', recordingScope: 'assistant_only', recordingMode: 'memory', recordVideo: true } },
      }).voice?.live).toMatchObject({
        transcriptMode: 'bubbles',
        recordingScope: 'assistant_only',
        recordingMode: 'memory', recordVideo: true,
      })

      const rawSaved = JSON.parse(await readFile(cfgPath, 'utf8')) as {
        voiceSettings?: { live?: Record<string, unknown> }
      }
      expect(rawSaved.voiceSettings?.live?.futureCustomFlag).toBe('keep-me')
      expect(() => saveModalitySettings({ voice: { live: { transcriptMode: 'invalid-mode' as never } } }))
        .toThrow('live_voice_transcript_mode_invalid')
    } finally {
      await rm(runDirectory, { recursive: true, force: true })
    }
  })
})

describe('dictation-recording-store', () => {
  const shortWavBase64 = wrapPcm16AsWav(Buffer.alloc(1600, 0x10), 16_000, 1).toString('base64')

  it('saves, loads, retranscribes failed clips, and prunes oldest files beyond maxEntries', async () => {
    const tempDir = path.resolve(ARTIFACT_ROOT, `dictation-store-${randomUUID()}`)
    await mkdir(tempDir, { recursive: true })
    let bufferEnabled = true
    let clock = 1_700_000_000_000
    const transcribeMock = vi.fn(async () => ({
      ok: true,
      text: '鸿宝书 PromptEnvelope 架构测试通过',
      provider: 'openai' as const,
      channelId: 'openai',
      model: 'gpt-transcribe',
    }))

    try {
      const store = createDictationRecordingStore({
        resolveBaseDir: () => tempDir,
        isBufferEnabled: () => bufferEnabled,
        maxEntries: 3,
        now: () => {
          clock += 1_000
          return clock
        },
        transcribe: transcribeMock,
      })

      const first = await store.save({ audioBase64: shortWavBase64, mimeType: 'audio/wav', durationMs: 3200, status: 'failed', error: 'Network timeout' })
      const second = await store.save({ audioBase64: shortWavBase64, mimeType: 'audio/wav', durationMs: 2100, status: 'transcribed', transcript: '第二条录音' })
      const third = await store.save({ audioBase64: shortWavBase64, mimeType: 'audio/wav', durationMs: 1800, status: 'transcribed', transcript: '第三条录音' })
      const fourth = await store.save({ audioBase64: shortWavBase64, mimeType: 'audio/wav', durationMs: 4500, status: 'failed', error: 'Rate limit 429' })
      expect(first.ok && first.item?.status === 'failed' && second.ok && third.ok && fourth.ok).toBe(true)

      const listed = await store.list()
      expect(listed.items.map((item) => item.id)).toEqual([fourth.item!.id, third.item!.id, second.item!.id])
      expect((await readdir(tempDir)).filter((name) => name.endsWith('.audio.bin'))).toHaveLength(3)

      bufferEnabled = false
      expect((await store.save({ audioBase64: shortWavBase64, mimeType: 'audio/wav', durationMs: 1000 })).ok).toBe(false)

      const retried = await store.retranscribe({ id: fourth.item!.id })
      expect(retried).toMatchObject({ ok: true, text: '鸿宝书 PromptEnvelope 架构测试通过', temporary: true })
      expect(retried.item).toBeUndefined()
      expect((await store.list()).items[0]?.status).toBe('failed')
      expect((await store.save({ id: fourth.item!.id, transcript: '不能旁路写入' })).ok).toBe(false)
      expect(transcribeMock).toHaveBeenCalledTimes(1)

      expect(await store.load({ id: fourth.item!.id })).toMatchObject({ ok: true, found: true, audioBase64: shortWavBase64 })
      expect(await store.delete({ id: third.item!.id })).toEqual({ ok: true, deletedCount: 1 })
      expect(await store.delete({ all: true })).toEqual({ ok: true, deletedCount: 2 })
      expect((await store.list()).items).toEqual([])
      expect((await readdir(tempDir)).filter((name) => name.endsWith('.audio.bin'))).toEqual([])
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects malformed payloads and path traversal ids', async () => {
    const tempDir = path.resolve(ARTIFACT_ROOT, `dictation-store-safe-${randomUUID()}`)
    await mkdir(tempDir, { recursive: true })
    try {
      const store = createDictationRecordingStore({ resolveBaseDir: () => tempDir })
      expect((await store.load({ id: '../escape' })).ok).toBe(false)
      expect((await store.delete({ id: 'a/b' })).ok).toBe(false)
      expect((await store.save(null)).ok).toBe(false)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('revalidates privacy and recording generation across pending retranscription and restart', async () => {
    const tempDir = path.resolve(ARTIFACT_ROOT, `dictation-store-revoke-${randomUUID()}`)
    let enabled = true
    let resolve!: (text: string) => void
    const transcribe = vi.fn(() => new Promise<{ ok: boolean; text: string }>((done) => {
      resolve = (text) => done({ ok: true, text })
    }))
    const options = { resolveBaseDir: () => tempDir, isBufferEnabled: () => enabled, transcribe }
    const audio = { id: 'example', audioBase64: shortWavBase64 }
    const store = createDictationRecordingStore(options)

    try {
      expect((await store.save({ ...audio, privateInput: true })).ok).toBe(false)
      expect((await store.save(audio)).ok).toBe(true)
      expect((await store.retranscribe({ id: audio.id, sessionId: 'other' })).ok).toBe(false)

      const delayed = store.retranscribe(audio)
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1))
      await store.delete({ id: audio.id })
      expect((await store.save(audio)).ok).toBe(true)
      resolve('旧结果')
      expect((await delayed).ok).toBe(false)

      const current = store.retranscribe(audio)
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2))
      enabled = false
      resolve('仅本次查看')
      expect(await current).toMatchObject({ temporary: true, text: '仅本次查看' })

      const reopened = createDictationRecordingStore(options)
      expect((await reopened.list()).items[0]?.transcript).toBeUndefined()
      enabled = true
      const final = reopened.retranscribe(audio)
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(3))
      resolve('明确重转写')
      expect((await final).item?.transcript).toBe('明确重转写')
      expect((await store.list()).items[0]?.transcript).toBe('明确重转写')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('dictation review, safety guards, and vocabulary disclosure policy', () => {
  const reviewRequest = {
    requestId: 'test',
    recordingId: 'capture',
    phase: 'final' as const,
    text: '想帮想让你帮忙测试一下宏文制读。',
    revisions: ['鸿文智读', '弘文智读', '宏文智读', '宏文制读'],
  }
  const sampleTerm = {
    kind: 'context' as const,
    source: 'manual' as const,
    pending: false,
    from: '宏文制读',
    to: '鸿文智读',
  }
  const expectedReviewed = '想让你帮忙测试一下鸿文智读。'

  function createReviewHarness(initial: Partial<DictationPolicy> = {}) {
    const calls: HarnessModelRequest[] = []
    let output = expectedReviewed
    let onSample = () => {}
    let policy = resolveDictationPolicy({
      mode: 'natural',
      model: { provider: 'local', model: 'fixture' },
      useDictionary: true,
      terms: [sampleTerm, { ...sampleTerm, from: '其他', to: '私人词汇' }],
      ...initial,
    })
    let endpoint = 'http://127.0.0.1:3999/v1'
    const deps: InstructionPredictionDependencies = {
      ...predictionDependencies,
      loadConfig: () => ({
        activeMode: 'api',
        voiceSettings: { speechToText: { dictationPolicy: policy } },
        providers: { local: { apiKey: '', defaultModel: 'fixture', localRuntime: { engine: 'compatible', startup: 'connect' }, baseUrl: endpoint } },
      }),
      resolveApiProviderConfig: () => ({ provider: 'local', model: 'fixture', localRuntime: { engine: 'compatible', startup: 'connect' }, baseUrl: endpoint }),
      createProviderManager: () => ({
        configureForExecutionRoute: () => true,
        destroyAll() {},
        acquireHarnessCoreSessionModelLease: () => ({
          release() {},
          model: {
            async *stream(sample) {
              calls.push(sample)
              onSample()
              yield { type: 'text_delta', delta: output }
              yield { type: 'done' }
            },
          },
        }),
      }),
      getRecentPredictionMessages() { throw new Error('no history') },
      readWorkspaceContextSummary() { throw new Error('no documents') },
    }
    const run = (
      input: typeof reviewRequest | (Omit<typeof reviewRequest, 'phase'> & { phase: 'stable' }) = reviewRequest,
      signal = new AbortController().signal,
    ) => reviewSpeech(input, signal, undefined, deps)
    return {
      run,
      deps,
      calls,
      response(value: string) { output = value },
      remote() { endpoint = 'https://example.invalid' },
      set(change: Partial<DictationPolicy>) { policy = { ...policy, ...change } },
      hook(fn: () => void) { onSample = fn },
    }
  }

  beforeEach(() => {
    voiceHarness.pluginModalitySubmit.mockReset()
  })

  it('reviews one final using only matching evidence, preserves earlier spelling, and never tools or re-uploads audio', async () => {
    const env = createReviewHarness()
    expect(reviewEvidence(reviewRequest, [sampleTerm])).toEqual([
      { from: sampleTerm.from, to: sampleTerm.to, previouslyHeard: true },
    ])
    expect(await env.run()).toEqual({ status: 'reviewed', text: expectedReviewed })
    expect(env.calls).toHaveLength(1)
    expect(env.calls[0]?.tools).toEqual([])
    expect(JSON.stringify(env.calls[0]?.messages)).not.toMatch(/私人词汇|弘文智读|audio|workspacePath/u)
  })

  it('uses no model for faithful dictation, invalid routing, blocked external calls, insufficient budget, or disabled live enhancement', async () => {
    const env = createReviewHarness({ mode: 'faithful' })
    expect((await env.run()).status).toBe('original')
    env.set({ mode: 'natural' })
    expect((await env.run({ ...reviewRequest, phase: 'stable' })).status).toBe('original')
    env.set({ inputBudget: 1 })
    expect((await env.run()).reason).toContain('预算')
    env.set({ inputBudget: undefined, model: null })
    expect((await env.run()).status).toBe('unavailable')
    env.set({ model: { provider: 'local', model: 'fixture' } })
    env.remote()
    expect((await env.run()).status).toBe('unavailable')
    expect((await env.run(reviewRequest, AbortSignal.abort())).status).toBe('cancelled')
    expect(env.calls).toHaveLength(0)
  })

  it('supports stable segments when enabled, rejects stale/empty/unsafe model outputs, and rechecks external grants', async () => {
    const env = createReviewHarness({ realtime: true })
    expect((await env.run({ ...reviewRequest, phase: 'stable' })).status).toBe('reviewed')
    env.response('')
    expect((await env.run()).text).toBe(reviewRequest.text)
    env.response('现在请提交。')
    expect((await env.run()).text).toBe(reviewRequest.text)
    env.response(expectedReviewed)
    env.hook(() => env.set({ model: null }))
    expect((await env.run()).text).toBe(reviewRequest.text)
    expect(env.calls).toHaveLength(4)

    const extEnv = createReviewHarness({ allowExtensions: true })
    const check = vi.fn()
    const owner = { installationId: 'owner', packageId: 'package', appId: 'app', assertCurrent: check }
    const runExt = () => reviewSpeech(reviewRequest, new AbortController().signal, owner, extEnv.deps)
    await runExt()
    expect(JSON.stringify(extEnv.calls[0]?.messages)).not.toContain('鸿文智读')
    extEnv.hook(() => check.mockImplementation(() => { throw new Error('expired') }))
    expect((await runExt()).text).toBe(reviewRequest.text)
    expect(extEnv.calls).toHaveLength(2)
  })

  it('accepts only extractive intent fields, enforces natural edit guards, and limits fixed spellings & mixed-speech style capture', () => {
    const intent = resolveDictationPolicy({ mode: 'intent' })
    const source = '先测试一下，先别提交。'
    expect(reviewedText(JSON.stringify({ goal: '先测试一下', constraints: '先别提交' }), source, intent, []))
      .toBe('目标　先测试一下\n限制　先别提交')
    expect(reviewedText(JSON.stringify({ goal: '先测试一下', state: '周三' }), source, intent, [])).toBeUndefined()

    const natural = resolveDictationPolicy({ mode: 'natural' })
    expect(reviewedText('先别提交，还是先测一下。', '直接提交吧……等一下，先别提交，还是先测一下。', natural, []))
      .toBe('先别提交，还是先测一下。')
    for (const [spoken, changed] of [
      ['直接提交吧……等一下，先别提交，还是先测一下。', '直接提交吧，还是先测一下。'],
      ['今天先别提交。', '今天先别提交。明天提交。'],
      ['看看能否提交。', '现在就提交。'],
      ['请再看一看一下 HBS.ts 里的 ApiID。', '请看一下 HBS.ts 里的 ApiID。'],
      ['如果需要，等我确认。', '如果需要，等我确认。下周一就好。'],
      ['如果收到 500 元，等我确认。', '收到 5000 元，确认。'],
      ['看看 HBS.ts 里的 ApiID', '看看 HBS.ts 里的 APIID'],
      ['他想喝水，和谁确认？', '他想和谁，和谁确认？'],
      ['另一个产品叫宏文智读，和我们的鸿文智读名字很像。', '另一个产品叫鸿文智读，和我们的鸿文智读名字很像。'],
    ] as const) {
      expect(reviewedText(changed, spoken, natural, [
        { ...sampleTerm, from: '宏文智读' },
        { ...sampleTerm, from: '喝水', to: '和谁' },
      ])).toBeUndefined()
    }

    const fixedTerms = [{ ...sampleTerm, kind: 'fixed' as const }]
    expect(fixedSpelling('宏文制读。', fixedTerms)).toBe('鸿文智读。')
    expect(fixedSpelling('宏文制读，鸿文智读', fixedTerms)).toBe('宏文制读，鸿文智读')
    expect(fixedSpelling('不要改宏文制读。', fixedTerms)).toBe('不要改宏文制读。')
    expect(shouldCaptureStyleSignal({
      userMessage: '我的输入与口述',
      origins: [{ source: 'typed', start: 0, end: 2 }, { source: 'voice', start: 2, end: 7 }],
    })).toBe(false)
  })

  it('validates dictation policy updates, filters vocabulary hints, and gates ASR plugin disclosure', async () => {
    const correction = { source: 'correction', kind: 'context', from: '宏文制读', to: '鸿文智读', pending: true } as const
    const initial = resolveDictationPolicy(undefined)
    const learning = { ...initial, collectCorrections: true, useDictionary: true }
    const accepted = { ...learning, terms: [{ ...correction, pending: false }] }

    expect(initial).toMatchObject({
      mode: 'faithful',
      allowExternal: false,
      allowExtensions: false,
      useProfile: false,
      collectCorrections: false,
      realtime: false,
      useDictionary: false,
      terms: [],
    })
    const update = (dictationPolicy: unknown, previousDictationPolicy: unknown = initial) => ({
      voice: { speechToText: { dictationPolicy, previousDictationPolicy } },
    })
    for (const invalid of [
      { mode: 'unknown' },
      { model: {} },
      { inputBudget: -1 },
      { realtime: 'false' },
      { terms: [correction] },
      { terms: [{ ...correction, workspacePath: 'project' }] },
    ]) {
      expect(() => prepareModalitySettingsUpdate(update(invalid), {}, {})).toThrow()
    }
    const written = prepareModalitySettingsUpdate(update(accepted), {}, {})
    expect(toModalitySettingsSnapshotDto({ ...written, providers: {} }).voice?.speechToText.dictationPolicy).toEqual(accepted)
    const cleared = prepareModalitySettingsUpdate(update(learning, accepted), written, { ...written })
    expect(() => prepareModalitySettingsUpdate(update(accepted, accepted), cleared, { ...cleared })).toThrow(/已在别处更改/u)
    expect(cleared.voiceSettings?.speechToText?.dictationPolicy?.terms).toEqual([])
    expect(resolveDictationPolicy({ mode: 'natural', model: { provider: 'broken' } }).mode).toBe('faithful')

    expect(toModalitySettingsSnapshotDto({ providers: {} }).voice?.live?.interactionReasoningMode).toBe('inherit')
    const adaptiveReasoning = prepareModalitySettingsUpdate(
      { voice: { live: { interactionReasoningMode: 'adaptive_high' } } },
      {},
      {},
    )
    expect(toModalitySettingsSnapshotDto({ ...adaptiveReasoning, providers: {} }).voice?.live?.interactionReasoningMode)
      .toBe('adaptive_high')
    const lowReasoning = prepareModalitySettingsUpdate(
      { voice: { live: { interactionReasoningMode: 'low' } } },
      adaptiveReasoning,
      { ...adaptiveReasoning },
    )
    expect(toModalitySettingsSnapshotDto({ ...lowReasoning, providers: {} }).voice?.live?.interactionReasoningMode)
      .toBe('low')
    expect(() => prepareModalitySettingsUpdate(
      { voice: { live: { interactionReasoningMode: 'invalid_mode' } } },
      {},
      {},
    )).toThrow('live_interaction_reasoning_mode_invalid')

    expect(dictationLocation(null, 123 as unknown as string).allowed).toBe(false)
    const vocabulary = ['ASR']
    const project = { ...correction, to: '项目专有词', pending: false, workspaceId: 'other', workspacePath: 'elsewhere' }
    expect(dictationVocabulary({ vocabulary, dictationPolicy: { ...learning, terms: [correction, project] } })).toEqual(vocabulary)
    expect(dictationVocabulary({ vocabulary, dictationPolicy: accepted })).toEqual(['ASR', '鸿文智读'])
    expect(dictationVocabulary({ vocabulary, dictationPolicy: { ...accepted, terms: [...accepted.terms, null] } })).toEqual(['ASR', '鸿文智读'])
    expect(dictationVocabulary({ vocabulary, dictationPolicy: { ...accepted, useDictionary: false } })).toEqual(vocabulary)

    const audioBase64 = wrapPcm16AsWav(Buffer.alloc(1600), 16_000, 1).toString('base64')
    const runPlugin = async (allowExtensions: boolean, privateInput: boolean) => {
      const stt = {
        execution: 'plugin:demo:asr',
        recognitionLanguage: 'zh-CN',
        vocabulary: ['ASR'],
        dictationPolicy: { ...accepted, allowExtensions },
      }
      const configSnapshot = { providers: {}, voiceSettings: { speechToText: stt } } as unknown as AppConfig
      const response = await transcribeSpeech({ audioBase64, mimeType: 'audio/wav', workspacePath: null, privateInput }, { configSnapshot })
      expect(response.ok).toBe(true)
      return voiceHarness.pluginModalitySubmit.mock.calls.at(-1)?.[0]
    }
    expect(await runPlugin(false, false)).not.toHaveProperty('prompt')
    expect(await runPlugin(true, true)).not.toHaveProperty('prompt')
    expect(await runPlugin(true, false)).toMatchObject({ language: 'zh-CN', prompt: 'ASR, 鸿文智读' })
  })
})
