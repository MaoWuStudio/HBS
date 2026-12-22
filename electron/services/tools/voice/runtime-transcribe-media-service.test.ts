// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { DEFAULT_GOOGLE_STT_MODEL } from '@shared/contracts/voiceRouting'
import { UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import { BUILTIN_REGEX_RULE_PACKS } from '@shared/regex'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ApiProviderConfig, AppConfig } from '../../config/config-store'
import * as attachments from '../../persistence/database/session-file-attachments'
import * as credentialPool from '../../providers/auth/provider-credential-pool-service'
import {
  inspectConfiguredVoiceChannel,
  selectNextVoiceCredential,
  synthesizeSpeech,
  transcribeSpeech,
  wrapPcm16AsWav,
} from '../../voice/runtime-voice-service'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { inspectConfiguredModalityChannel, selectNextModalityApiKey } from '../modality-provider-credentials'
import { withGeneratedVideo } from '../video-generation/runtime-video-generation-service'
import { runRuntimeTranscribeMedia } from './runtime-transcribe-media-service'

vi.mock('../../config/regex-rules-settings', () => ({ resolveHostEffectiveRegexPacks: () => BUILTIN_REGEX_RULE_PACKS }))

const EXECUTION_CONTEXT = {
  sessionId: 'sess-transcribe-1',
  workspaceId: 'ws-1',
  workspaceRoot: 'C:\\workspace',
} as unknown as Readonly<ToolExecutionContext>

function createMockAuthority(files: Map<string, Buffer>) {
  const written = new Map<string, Buffer>()
  const authority = {
    resolvePathWithinToolExecutionContext: (_ctx: unknown, rel: string) => {
      if (rel.startsWith('..')) throw new Error('outside_workspace')
      const normalized = rel.replace(/\\/gu, '/')
      return {
        relativePath: normalized,
        absolutePath: path.join('C:\\workspace', normalized),
      }
    },
    captureHostReadableFileIdentity: ({ target }: { target: { relativePath: string } }) => {
      if (!files.has(target.relativePath)) {
        throw Object.assign(new Error(`File not found: ${target.relativePath}`), { code: 'ENOENT' })
      }
      return { ino: 1 }
    },
    readHostReadableFile: ({ target }: { target: { relativePath: string } }) => {
      const buf = files.get(target.relativePath)
      if (!buf) throw new Error('ENOENT')
      return buf
    },
    captureHostAuthorizedPathIdentity: ({ target }: { target: { relativePath: string } }) => {
      if (!files.has(target.relativePath) && !written.has(target.relativePath)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return { ino: 2 }
    },
    writeHostAuthorizedFile: ({ target, content }: { target: { relativePath: string }; content: Buffer | string }) => {
      written.set(target.relativePath, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'))
    },
  } as unknown as WorkspaceFilesystemAuthorityPort
  return { authority, written }
}

describe('runtime-transcribe-media-service', () => {
  it('uploads a >25 MiB snapshot to the bound loopback endpoint with word timings', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const directory = fs.mkdtempSync(path.join(parent, 'secretary-modality-'))
    const filename = path.join(directory, 'long.wav')
    const size = 26 * 1024 * 1024
    try {
      fs.writeFileSync(filename, Buffer.from('RIFF1234WAVE'))
      fs.truncateSync(filename, size)
      const { authority } = createMockAuthority(new Map())
      const dispose = vi.fn()
      authority.captureHostReadableFileIdentity = vi.fn().mockReturnValue({ byteLength: String(size) })
      authority.createHostReadableFileSnapshot = vi.fn().mockResolvedValue({ absolutePath: filename, byteLength: size, dispose })
      const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe('http://127.0.0.1:8200/v1/audio/transcriptions')
        expect(new Headers(init?.headers).has('Authorization')).toBe(false)
        expect(init?.body).toBeInstanceOf(FormData)
        const form = init!.body as FormData
        expect((form.get('file') as File).size).toBe(size)
        expect(form.get('response_format')).toBe('verbose_json')
        return Response.json({ text: 'Hi <|LAUGHTER|>', words: [{ word: 'Hi', start: 0.2, end: 0.5 }], segments: [{ text: 'Hi', start: 0, end: 1, speaker: 'A' }] })
      })
      const result = await runRuntimeTranscribeMedia({
        args: { path: 'long.wav', timestamps: 'word' },
        sessionId: 's',
        executionContext: EXECUTION_CONTEXT,
        filesystemAuthority: authority,
        configSnapshot: { activeMode: 'api', providers: { api_local: { baseUrl: 'http://127.0.0.1:8200' } }, voiceSettings: { speechToText: { execution: 'api_local' } } } as AppConfig,
        fetchImpl,
      })
      expect(result).toMatchObject({ status: 'completed', data: { byteLength: size, channelId: 'api_local', words: [{ word: 'Hi', startMs: 200, endMs: 500 }], segments: [{ speaker: 'A' }], acousticEvents: [{ kind: 'LAUGHTER' }] } })
      expect(dispose).toHaveBeenCalledOnce()
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('uses keyless compatible speech with voice profile and reference hints', async () => {
    const configSnapshot = { activeMode: 'api', providers: { api_local: { baseUrl: 'http://[::1]:8300/v1' } }, voiceSettings: { textToSpeech: { execution: 'api_local' } } } as AppConfig
    const referenceAudioFile = path.resolve('.tmp/test-artifacts/ref.wav')
    const result = await synthesizeSpeech({ text: 'Hello', voice: 'my-voice', speed: 1.1, voiceProfileId: 'speaker', referenceText: 'Hello' }, {
      configSnapshot,
      referenceAudioFile,
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe('http://[::1]:8300/v1/audio/speech')
        expect(new Headers(init?.headers).has('Authorization')).toBe(false)
        expect(JSON.parse(String(init?.body))).toMatchObject({ voice: 'my-voice', speed: 1.1, voiceProfileId: 'speaker', referenceAudioPath: referenceAudioFile, referenceText: 'Hello' })
        return new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } })
      },
    })
    expect(result).toMatchObject({ ok: true, channelId: 'api_local', mimeType: 'audio/mpeg' })
  })

  it('reads an admitted audio attachment in read-only mode without a workspace copy', async () => {
    const address = 'hongbaoshu://attachment/audio-1'
    const wav = wrapPcm16AsWav(Buffer.alloc(3200), 16_000, 1)
    const read = vi.spyOn(attachments, 'readSessionFileAttachment').mockReturnValue({
      attachmentId: 'audio-1', attachmentIndex: 0, messageId: 'u', type: 'file', name: 'voice.wav', content: wav.toString('base64'),
    })
    const { authority, written } = createMockAuthority(new Map())
    try {
      const outcome = await runRuntimeTranscribeMedia({
        args: { path: address, provider: 'openai' },
        sessionId: 'sess-transcribe-1',
        executionContext: EXECUTION_CONTEXT,
        filesystemAuthority: authority,
        readOnlySandbox: true,
        configSnapshot: { activeMode: 'api', providers: { openai: { apiKeys: [{ id: 'a', name: 'Test', apiKey: 'fixture', enabled: true }] } } } as AppConfig,
        fetchImpl: async () => Response.json({ text: 'Original audio' }),
      })
      expect(read).toHaveBeenCalledWith('sess-transcribe-1', address)
      expect(outcome).toMatchObject({ status: 'completed', data: { path: address, text: 'Original audio', byteLength: wav.length } })
      expect(written.size).toBe(0)
    } finally {
      read.mockRestore()
    }
  })

  it('transcribes workspace audio via google-vertex and optionally saves UTF-8 transcript into workspace', async () => {
    const wavBytes = wrapPcm16AsWav(Buffer.alloc(3200, 0x08), 16_000, 1)
    const { authority, written } = createMockAuthority(new Map([['meetings/standup.wav', wavBytes]]))
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '今天完成了语音路由和音视频转写工具。' }] } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    const config = {
      activeMode: 'api',
      providers: {
        'google-vertex': {
          baseUrl: 'https://aiplatform.us.rep.googleapis.com/v1/projects/hbs-test/locations/us/endpoints/openapi',
          apiKeys: [{ id: 'v1', name: 'Vertex', apiKey: 'AQ.vertex-test', enabled: true }],
        },
      },
    } as unknown as AppConfig

    const outcome = await runRuntimeTranscribeMedia({
      args: { path: 'meetings/standup.wav', language: 'zh-CN', saveToPath: 'meetings/standup.txt' },
      sessionId: 'sess-transcribe-1',
      executionContext: EXECUTION_CONTEXT,
      filesystemAuthority: authority,
      configSnapshot: config,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(outcome).toEqual({
      status: 'completed',
      data: {
        status: 'completed',
        path: 'meetings/standup.wav',
        mimeType: 'audio/wav',
        byteLength: wavBytes.length,
        provider: 'google',
        channelId: 'google-vertex',
        model: DEFAULT_GOOGLE_STT_MODEL,
        text: '今天完成了语音路由和音视频转写工具。',
        charCount: 18,
        savedToPath: 'meetings/standup.txt',
      },
    })
    expect(written.get('meetings/standup.txt')?.toString('utf8')).toBe('今天完成了语音路由和音视频转写工具。')
  })

  it('blocks saveToPath when session sandbox is read-only without calling upstream STT', async () => {
    const wavBytes = wrapPcm16AsWav(Buffer.alloc(1600, 0x01), 16_000, 1)
    const { authority } = createMockAuthority(new Map([['clip.wav', wavBytes]]))
    const fetchMock = vi.fn()

    const outcome = await runRuntimeTranscribeMedia({
      args: { path: 'clip.wav', saveToPath: 'clip.txt' },
      sessionId: 'sess-transcribe-1',
      executionContext: EXECUTION_CONTEXT,
      filesystemAuthority: authority,
      readOnlySandbox: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(outcome).toMatchObject({ status: 'blocked', reasonCode: 'transcribe_media_save_blocked_read_only' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends audio/m4a for workspace .m4a recordings to Gemini Interactions STT', async () => {
    const m4aBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])
    const { authority } = createMockAuthority(new Map([['voice/note.m4a', m4aBytes]]))
    let capturedBody: Record<string, unknown> | undefined
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Response.json({ output_text: 'M4A 语音笔记' })
    })
    const config = {
      activeMode: 'api',
      providers: { google: { apiKeys: [{ id: 'g1', name: 'Studio', apiKey: 'AIza-m4a-test', enabled: true }] } },
    } as unknown as AppConfig

    const outcome = await runRuntimeTranscribeMedia({
      args: { path: 'voice/note.m4a', provider: 'google', model: 'gemini-3.5-transcribe' },
      sessionId: 'sess-transcribe-1',
      executionContext: EXECUTION_CONTEXT,
      filesystemAuthority: authority,
      configSnapshot: config,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    expect(outcome).toMatchObject({ status: 'completed', data: { mimeType: 'audio/m4a', text: 'M4A 语音笔记' } })
    expect(capturedBody).toMatchObject({
      model: 'gemini-3.5-transcribe',
      input: [{ type: 'audio', mime_type: 'audio/m4a' }],
    })
  })
})

describe('modality credential pool and media transport admission', () => {
  const keys = [
    { id: 'first', name: 'First', apiKey: 'test-first', enabled: true },
    { id: 'fixed', name: 'Fixed', apiKey: 'test-fixed', enabled: true },
  ]
  const fixed: ApiProviderConfig = { activeApiKeyId: 'fixed', keyRotationMode: 'manual', apiKeys: keys }
  const retryAt = Date.UTC(2035, 0, 1)
  let pool: MockInstance<typeof credentialPool.selectProviderCredential>

  beforeEach(() => {
    pool = vi.spyOn(credentialPool, 'selectProviderCredential')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe.each(['voice', 'image'])('%s credential pool admission', kind => {
    function choose(config = fixed, excluded: string[] = []) {
      const snapshot = { providers: { openai: config } }
      if (kind === 'voice') {
        const channel = inspectConfiguredVoiceChannel('openai', snapshot)
        return channel && selectNextVoiceCredential(channel, 'test', excluded)
      }
      const channel = inspectConfiguredModalityChannel('openai', snapshot)
      return channel && selectNextModalityApiKey(channel, 'test', excluded)
    }

    it('uses the fixed identity even when it is not first', () => {
      pool.mockReturnValue({ reason: 'fixed', credentialId: 'fixed' })
      expect(choose()?.apiKey).toBe('test-fixed')
    })

    it('does not replace an explicitly unavailable fixed identity with the first key', () => {
      pool.mockReturnValue({ reason: 'unavailable', retryAt })
      expect(choose()).toBeNull()
    })

    it('respects the manual selection even when the pool file cannot be read', () => {
      pool.mockImplementation(() => { throw new Error('I/O') })
      expect(choose()?.apiKey).toBe('test-fixed')
    })

    it('never uses a sibling when the fixed key endpoint is unreadable', () => {
      pool.mockReturnValue({ reason: 'unavailable' })
      expect(choose({ ...fixed, apiKeys: [keys[0]!, { ...keys[1]!, baseUrl: UNREADABLE_PROVIDER_ROUTE_ENDPOINT }] })).toBeNull()
    })

    it('does not bypass exclusions and honors a new pool allocation', () => {
      const automatic: ApiProviderConfig = { ...fixed, keyRotationMode: 'round_robin' }
      pool.mockReturnValue({ reason: 'round_robin', credentialId: 'fixed' })
      expect(choose(automatic, ['fixed'])).toBeNull()
      expect(pool.mock.calls[0]?.[3]?.exclude).toContain('fixed')
      pool.mockReturnValue({ reason: 'round_robin', credentialId: 'first' })
      expect(choose(automatic, ['fixed'])?.apiKey).toBe('test-first')
    })

    it('allows a keyless local endpoint without allocating a key', () => {
      expect(choose({ baseUrl: 'http://127.0.0.1:8000/v1' })).toMatchObject({ credentialId: 'loopback', apiKey: '' })
      expect(pool).not.toHaveBeenCalled()
    })
  })

  it.each(['openai', 'google'])('does not send a %s video job with an unavailable key', async channelId => {
    pool.mockReturnValue({ reason: 'unavailable', retryAt })
    const send = vi.fn<typeof fetch>(async () => new Response('', { status: 400 }))
    const config: AppConfig = { activeMode: 'api', providers: { [channelId]: fixed } }
    // Use a recognized Google route to exercise credential allocation, not model rejection.
    const model = channelId === 'google' ? 'gemini-omni-1.2-flash' : 'test'
    await expect(withGeneratedVideo({ prompt: 'test', model, channelId }, {}, new AbortController().signal,
      vi.fn(), config, send)).rejects.toMatchObject({ retryAt })
    expect(send).not.toHaveBeenCalled()
  })

  it('uses the same key and endpoint for an OpenAI-compatible video request', async () => {
    pool.mockReturnValue({ reason: 'fixed', credentialId: 'fixed' })
    const send = vi.fn<typeof fetch>(async () => new Response('', { status: 400 }))
    const provider = { ...fixed, apiKeys: [keys[0]!, { ...keys[1]!, baseUrl: 'https://relay.example.com/v1' }] }
    const config: AppConfig = { activeMode: 'api', providers: { openai: provider } }
    await expect(withGeneratedVideo({ prompt: 'test', model: 'test', channelId: 'openai' }, {}, new AbortController().signal,
      vi.fn(), config, send)).rejects.toThrow('HTTP 400')
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]?.[0]).toBe('https://relay.example.com/v1/videos')
    expect(new Headers(send.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer test-fixed')
  })

  it('returns the pool deadline without submitting speech for transcription', async () => {
    pool.mockReturnValue({ reason: 'unavailable', retryAt })
    const send = vi.fn<typeof fetch>(async () => new Response('', { status: 400 }))
    const config: AppConfig = { activeMode: 'api', providers: { google: fixed } }
    const result = await transcribeSpeech({
      mimeType: 'audio/wav', audioBase64: wrapPcm16AsWav(Buffer.alloc(3200, 1), 16_000, 1).toString('base64'),
    }, { configSnapshot: config, fetchImpl: send })
    expect(send).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: false, retryAt })
  })
})
