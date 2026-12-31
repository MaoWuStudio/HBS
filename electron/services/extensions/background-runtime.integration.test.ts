// SPDX-License-Identifier: MPL-2.0
import { createElectronMock } from '../../test-support/electron-mock'
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { execFileSync, spawnSync } from 'node:child_process'
import { bindMediaReader } from '../workspace/media/media-review'
import { projectHbsHarnessMediaRead } from '../harness/tool-bindings/media-read-tool'
import { retainChatStoredBytes } from '../persistence/chat-stored-file'
import { readAppShutdownActivity } from '../config/app-shutdown-activity'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, promises as fs, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import Database from 'better-sqlite3'
import { net } from 'electron'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { parsePersonalCommand } from '@shared/commands/personalCommands'
import { parseAuxiliarySettings } from '@shared/providers/auxiliaryRouting'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import type { ProviderVisionOverride } from '@shared/providers/providerVisionOverrides'
import { resolveApiProviderConfig } from '../routing/api-provider-config'
import { resolveChatTurnCapabilities } from '../chat/dispatch/chat-turn-capabilities'
import { resolveSessionToolSurfacePolicy } from '../harness/agents/agent-runtime-context-policy'
import { configureProviderNeutralCommandTaskHistoryRoot } from '../tools/runtime-command/provider-neutral-command-executor'
import { verifyProviderModel } from '../ai/provider-verification'
import { createProviderStructuredToolsIdentity, readProviderStructuredToolsCapability, resetProviderStructuredToolsCapabilityMemoryForTest } from '../providers/capabilities/provider-structured-tools-capability'
import { governProviderModel, observeModelPolicyChanges } from '../config/model-governance'
import { ProviderManagementService } from '../config/provider-management'
import { loadConfig, updateConfig } from '../config/config-store'
import { saveAuxiliarySettings } from '../config/auxiliary-routing-settings'
import { closeDatabase, getDb } from '../persistence/database/app-database'
import { clearAgentUsageInDatabase } from '../persistence/agent-usage-ledger'
import { readAgentUsageInDatabase } from '../persistence/agent-usage-read-model'
import { parseTranscription } from '../voice/transcription-contract'
import { installScheduledTaskService } from '../harness/schedules/scheduled-task-service'
import { editPersonalCommand } from '../assets/personal-command-store'
import { executeBackgroundCapability, inspectBackgroundCapability, type CapabilityExecution } from './background-capabilities'
import { modalityDestination } from './background-modality-routing'
import { abortBinding, execute, interrupt } from './background-executor'
import { parseBackgroundTask } from './background-manifest'
import { BackgroundStore, grantOwner, registrations, type Registration, type Run } from './background-store'
import { deliverBackgroundTask, manageBackgroundTasks, startBackgroundTasks } from './background-runtime'
import { ExtensionModalityBridge } from './extension-modality-bridge'
import { getExtensionManager } from './extension-manager-instance'
import { managePersonalAutomation } from './personal-automation'

const mocks = vi.hoisted(() => ({
  root: '',
  mode: 'real' as 'real' | 'executor' | 'install',
  // Executor & install mocks
  installations: vi.fn(),
  inspect: vi.fn(),
  compute: vi.fn<(input: CapabilityExecution) => Promise<unknown>>(),
  service: vi.fn(),
  notify: vi.fn(),
  blocked: vi.fn(),
  beginUsage: vi.fn(),
}))

vi.mock('electron', () => createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  net: { fetch: globalThis.fetch },
}).electronMock)
vi.mock('../persistence/app-storage-paths', async (original) => ({
  ...(await original<typeof import('../persistence/app-storage-paths')>()),
  resolveAppStorageBaseDir: () => mocks.root,
  resolveAppStorageBaseDirAsync: async () => mocks.root,
}))
vi.mock('./extension-manager-instance', async (original) => {
  const actual = await original<typeof import('./extension-manager-instance')>()
  return {
    ...actual,
    getExtensionManager: () =>
      mocks.mode === 'executor'
        ? ({ ownedServiceKeys: () => ['store'], readWorkbenchInstallations: mocks.installations } as unknown as ReturnType<typeof actual.getExtensionManager>)
        : actual.getExtensionManager(),
  }
})
vi.mock('./extension-plugin-service-bridge', async (original) => {
  const actual = await original<typeof import('./extension-plugin-service-bridge')>()
  return {
    ...actual,
    callPluginService: (...args: Parameters<typeof actual.callPluginService>) =>
      mocks.mode === 'executor' ? mocks.service(...args) : actual.callPluginService(...args),
  }
})
vi.mock('./background-capabilities', async (original) => {
  const actual = await original<typeof import('./background-capabilities')>()
  return {
    ...actual,
    inspectBackgroundCapability: (...args: Parameters<typeof actual.inspectBackgroundCapability>) =>
      mocks.mode === 'real' ? actual.inspectBackgroundCapability(...args) : mocks.inspect(...args),
    executeBackgroundCapability: (...args: Parameters<typeof actual.executeBackgroundCapability>) =>
      mocks.mode === 'real' ? actual.executeBackgroundCapability(...args) : mocks.compute(...args),
  }
})
vi.mock('./extension-mcp', async (original) => {
  const actual = await original<typeof import('./extension-mcp')>()
  return {
    ...actual,
    pluginMcpId: (owner: string, id: string) => (mocks.mode === 'executor' ? owner + ':' + id : actual.pluginMcpId(owner, id)),
  }
})
vi.mock('../persistence/agent-usage-observer', async (original) => {
  const actual = await original<typeof import('../persistence/agent-usage-observer')>()
  return {
    ...actual,
    beginUsageOperation: (...args: Parameters<typeof actual.beginUsageOperation>) =>
      mocks.mode === 'executor' ? mocks.beginUsage(...args) : actual.beginUsageOperation(...args),
  }
})
vi.mock('../persistence/agent-usage-budget', async (original) => {
  const actual = await original<typeof import('../persistence/agent-usage-budget')>()
  return {
    ...actual,
    usageBudgetBlocked: (...args: Parameters<typeof actual.usageBudgetBlocked>) =>
      mocks.mode === 'executor' ? mocks.blocked(...args) : actual.usageBudgetBlocked(...args),
  }
})
vi.mock('../secretary/secretary-runtime', async (original) => {
  const actual = await original<typeof import('../secretary/secretary-runtime')>()
  return {
    ...actual,
    reportBackgroundResult: (...args: Parameters<typeof actual.reportBackgroundResult>) =>
      mocks.mode === 'executor' ? mocks.notify(...args) : actual.reportBackgroundResult(...args),
  }
})

const parent = path.resolve('.tmp/test-artifacts')

describe('background capability routing, modality transports, transcription and model governance', () => {
  const modelId = 'deepseek-chat'
  const scope = { capability: 'text.extract', installationId: 'book', taskId: 'extract' }
  const a = { provider: 'original', modelId }, b = { provider: 'plugin-b', modelId }, c = { provider: 'task-c', modelId }
  const requests: { path: string; body: string }[] = []
  let reply: string
  let transcriptionPayload: unknown
  let onRequest: (() => void) | undefined

  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += String(part)
    requests.push({ path: req.url ?? '', body })
    onRequest?.()
    if (reply === 'rejected' || reply === 'limited') {
      res.writeHead(reply === 'rejected' ? 400 : 429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: reply === 'rejected' ? 'Tools are not supported here' : 'Rate limit, private diagnostic' } }))
      return
    }
    if (reply === 'inspect image') {
      const data = body.match(/data:image\/png;base64,([a-zA-Z0-9+/=]+)/u)?.[1]
      const pixel = data && (await sharp(Buffer.from(data, 'base64')).raw().toBuffer())
      if (pixel) reply = pixel[0] ? (pixel[1] ? 'yellow' : 'red') : pixel[1] ? 'green' : 'blue'
    }
    if (body.includes('hbs_probe') && reply !== 'no tools') {
      const token = body.match(/hbs-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/iu)?.[0]
      const call = { index: 0, id: 'tool-probe', type: 'function', function: { name: 'hbs_probe', arguments: '{}' } }
      const delta = token ? { role: 'assistant', content: token } : { role: 'assistant', tool_calls: [call] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({
        id: 'probe-response', object: 'chat.completion.chunk', model: modelId,
        choices: [{ index: 0, delta, finish_reason: token ? 'stop' : 'tool_calls' }],
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13, prompt_tokens_details: { cached_tokens: 0 } },
      }) + '\n\ndata: [DONE]\n\n')
      return
    }
    if (req.url?.includes('/api_native/')) {
      if (body.includes('reject-review')) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream-private-detail' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const text = body.includes('keywords') ? '{"keywords":["native"]}' : 'native'
      res.end('data: ' + JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
      }) + '\n\n')
      return
    }
    if (req.url?.endsWith('/audio/speech')) { res.writeHead(200, { 'Content-Type': 'audio/wav' }); res.end('RIFF1234WAVE1234'); return }
    if (req.url?.endsWith('/audio/transcriptions')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(transcriptionPayload ?? { text: 'caption' })); return }
    if (req.url?.endsWith('/videos')) { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(Buffer.from('000000106674797069736f6d00000000', 'hex')); return }
    if (req.url?.endsWith('/upload/image')) { res.end(JSON.stringify({ name: 'input.png', type: 'input' })); return }
    if (req.url?.endsWith('/prompt')) { res.end(JSON.stringify({ prompt_id: 'edit' })); return }
    if (req.url?.endsWith('/history/edit')) {
      res.end(JSON.stringify({ edit: { status: { completed: true, status_str: 'success' },
        outputs: { 3: { images: [{ filename: 'done.png', type: 'output' }] } } } }))
      return
    }
    if (req.url?.includes('/view?')) {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'))
      return
    }
    if (req.url?.endsWith('/images/generations') || req.url?.endsWith('/images/edits')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' }] }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({
      id: 'answer', object: 'chat.completion.chunk', model: modelId,
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } },
    }) + '\n\ndata: [DONE]\n\n')
  })

  const configure = (routes: unknown[]) => saveAuxiliarySettings(parseAuxiliarySettings({
    groups: [{ id: 'fallback', name: 'fallback', targets: [{ provider: 'removed', modelId }, c] }],
    default: { mode: 'model', target: a, localOnly: true }, tasks: {}, routes,
  }))

  beforeAll(async () => {
    mocks.mode = 'real'
    mkdirSync(parent, { recursive: true })
    mocks.root = mkdtempSync(path.join(parent, 'background-route-'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(mocks.root, 'local-space'))
    configureProviderNeutralCommandTaskHistoryRoot(mocks.root)
    const address = await listenOnFetchLoopback(server)
    updateConfig({
      activeMode: 'api',
      providers: Object.fromEntries([a, b, c, { provider: 'api_local' }].map(({ provider }) => [provider, {
        localRuntime: { engine: 'compatible', startup: 'connect' },
        defaultModel: modelId, modelAllowlist: [modelId], modelAllowlistMode: 'implicit', openaiProtocol: 'chat_completions',
        baseUrl: 'http://127.0.0.1:' + address.port + '/' + provider + '/v1',
      }])),
    })
  })

  beforeEach(() => {
    mocks.mode = 'real'
    requests.length = 0
    onRequest = undefined
    transcriptionPayload = undefined
    reply = '{"keywords":["river"]}'
    configure([])
  })

  afterAll(async () => {
    server.closeAllConnections()
    server.close()
    await closeDatabase()
    vi.unstubAllEnvs()
    if (path.dirname(mocks.root) !== parent) throw new Error('Invalid fixture')
    rmSync(mocks.root, { recursive: true, force: true })
  })

  function run(overrides: Partial<Parameters<typeof executeBackgroundCapability>[0]> = {}) {
    const runId = randomUUID()
    return executeBackgroundCapability({
      ...scope, signal: new AbortController().signal, assertCurrent() {},
      usage: { database: getDb(), executor: 'plugin', origin: 'plugin', trigger: 'manual', mode: 'background', operation: 'plugin_task', rootRunId: runId, runId, workspacePath: null, installationId: scope.installationId, taskId: scope.taskId },
      instruction: 'Extract keywords', data: 'river', schema: { type: 'object', properties: { keywords: { type: 'array', items: { type: 'string' } } } },
      ...overrides,
    })
  }

  function chatTurn(workspacePath?: string) {
    const appConfig = loadConfig()
    return resolveChatTurnCapabilities({
      sessionId: 'test', workspacePath, direct: true, providerName: a.provider, model: modelId, appConfig,
      apiProviderConfig: resolveApiProviderConfig(a.provider, modelId, appConfig),
      toolSurfacePolicy: resolveSessionToolSurfacePolicy(appConfig, {}),
      capabilityEntries: ['transcribe_media', 'generate_image', 'file_read'].map((name) => ({
        name, id: name, kind: 'builtin.tool', sourceRef: { kind: 'builtin', id: name, name }, enabled: true, mounted: true, risk: 'low', trust: 'builtin', workspaceScoped: true, labels: [],
        audit: { inspectable: true, executable: true, state: 'ready', reason: '', warnings: [] },
      })),
    })
  }

  function setVision(rule?: ProviderVisionOverride) {
    updateConfig((config) => {
      const channel = config.providers.original
      const endpoint = fingerprintProviderEndpoint(channel.baseUrl)
      return { providers: { ...config.providers, original: { ...channel, visionOverridesByEndpoint: rule ? { [endpoint]: { [modelId]: rule } } : {} } } }
    })
  }

  it('resolves host-owned scopes, enforces restrictions/fallbacks, projects image bytes, and rejects stale routing', async () => {
    configure([{ capability: scope.capability, installationId: scope.installationId, mode: 'model', target: b }, { ...scope, mode: 'model', target: c }])
    for (const [identity, target, source] of [[scope, c, 'task'], [{ ...scope, taskId: 'other' }, b, 'plugin'], [{ ...scope, installationId: 'other' }, a, 'default']] as const) {
      expect(await inspectBackgroundCapability(identity)).toMatchObject({ available: true, provider: target.provider, model: modelId, source, localOnly: true })
    }
    expect(requests).toHaveLength(0)
    await expect(run()).resolves.toEqual({ keywords: ['river'] })
    expect(requests[0].path).toBe('/task-c/v1/chat/completions')
    expect(JSON.parse(requests[0].body).tools ?? []).toEqual([])
    expect(getDb().prepare('SELECT kind, provider, installationId, taskId, inputTokens, outputTokens FROM agent_usage_facts').all()).toContainEqual({
      kind: 'inference', provider: c.provider, installationId: scope.installationId, taskId: scope.taskId, inputTokens: 7, outputTokens: 3,
    })
    expect(readAgentUsageInDatabase(getDb(), { installationId: scope.installationId })).toMatchObject({ measuredRequests: 1, totalTokens: 10 })

    requests.length = 0
    configure([{ capability: scope.capability, mode: 'off' }, { ...scope, mode: 'model', target: c }])
    await expect(run()).rejects.toThrow('disabled')
    configure([{ ...scope, mode: 'group', groupId: 'missing' }])
    await expect(run()).rejects.toThrow('missing_group')
    await expect(run({ capability: 'media.understand', media: [{ bytes: Buffer.from('RIFF1234WAVE'), mimeType: 'audio/wav', name: 'a.wav' }] })).rejects.toThrow('unsupported_input')
    expect(requests).toHaveLength(0)
    configure([{ ...scope, mode: 'group', groupId: 'fallback' }])
    expect(await inspectBackgroundCapability(scope)).toMatchObject({ available: true, provider: c.provider })
    await expect(run()).resolves.toEqual({ keywords: ['river'] })

    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    await expect(run({ capability: 'media.understand', media: [{ bytes, mimeType: 'image/png', name: 'a.png' }] })).resolves.toEqual({ keywords: ['river'] })
    expect(requests.at(-1)!.body).toContain(bytes.toString('base64'))
    reply = 'not JSON'; await expect(run()).rejects.toThrow('invalid_output')
    onRequest = () => configure([{ ...scope, mode: 'off' }]); await expect(run()).rejects.toThrow('cancelled')
  })

  it.skipIf(['ffmpeg', 'ffprobe'].some(cmd => spawnSync(cmd, ['-version'], { windowsHide: true }).status !== 0))(
    'reviews only the selected clip on the configured media route and refuses stale or disabled destinations', async () => {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('fixture')
      const target = { provider: 'api_native', modelId: 'gemini-3-flash-preview' }
      updateConfig(prev => ({ providers: { ...prev.providers, [target.provider]: {
        localRuntime: { engine: 'compatible', startup: 'connect' }, defaultModel: target.modelId, modelAllowlist: [target.modelId],
        openaiProtocol: 'google_generate_content', baseUrl: 'http://127.0.0.1:' + address.port + '/api_native/v1beta',
      } } }))
      const capability = 'media.understand'
      expect(bindMediaReader(loadConfig())).toBeUndefined()
      configure([{ capability, mode: 'model', target }])
      expect(bindMediaReader(loadConfig(), 'openai', ['google'])).toBe('openai')
      const route = bindMediaReader(loadConfig())
      if (typeof route !== 'object') throw new Error('missing routed reader')
      const signal = new AbortController().signal
      const src = path.join(mocks.root, 'source.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=2',
        '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'mpeg4', src], { windowsHide: true })
      const storedFile = await retainChatStoredBytes(await fs.readFile(src), signal)
      const read = (args: Record<string, string | number | boolean | string[]>) => projectHbsHarnessMediaRead({
        route, sessionId: 'review', name: 'source.mp4', path: src, args: { path: src, ...args }, storedFile, signal, assertCurrent() {},
      })
      const selected = { review: 'Describe 0.45 s', fps: 10, start_sec: 0.3, end_sec: 0.7, tracks: ['video'] }
      await expect(read({})).rejects.toThrow(/No native/)
      await expect(read({ ...selected, metadata_only: true })).rejects.toThrow()
      await expect(read({ metadata_only: true })).resolves.toMatchObject({ programData: { hasAudio: true } })
      expect(requests).toHaveLength(0)
      const result = await read(selected)
      expect(result.content).toHaveLength(1)
      expect(result.programData).toMatchObject({ transfer: 'selected_clip_for_review', review: {
        summary: 'native', provider: target.provider, tracks: ['video'], startSec: 0.3, endSec: 0.7, timeBase: 'source_seconds',
      } })
      const body = requests[0].body
      expect(body).not.toContain('source.mp4')
      expect(body).not.toContain('clip.webm')
      expect(body).toContain('source [0.3, 0.7)')
      expect(body).toContain('Clip 0 s = source 0.3 s')
      expect(body).toContain('source seconds (clip time + 0.3 s)')
      expect(body).toContain(selected.review)
      expect(body).toContain('"fps":10')
      expect(body).not.toContain('startOffset')
      const encoded = /"data"\s*:\s*"([A-Za-z0-9+/=]+)"/u.exec(body)?.[1]
      if (!encoded) throw new Error('missing clip bytes')
      const probe = execFileSync('ffprobe', ['-v','error','-count_frames','-show_entries','stream=codec_type,nb_read_frames','-of','json','pipe:0'],
        { windowsHide: true, input: Buffer.from(encoded, 'base64') })
      expect(JSON.parse(probe.toString()).streams).toEqual([{ codec_type: 'video', nb_read_frames: '4' }])
      const audio = { review: 'Listen at 1.25 s', tracks: ['audio'], end_sec: 1.5 }
      await read({ ...audio, start_sec: 1 })
      expect(requests[1].body).toContain('source [1, 1.5)')
      expect(requests[1].body).toContain(audio.review)
      await read(audio)
      expect(requests[2].body).toContain(audio.review)
      expect(requests[2].body).not.toContain('Clip 0 s')
      const failure = await read({ ...selected, review: 'reject-review' })
      expect(JSON.stringify(failure)).not.toContain('upstream-private-detail')
      expect(failure).toMatchObject({ status: 'failed', reasonCode: 'media_review_failed',
        programData: { capability, startSec: 0.3, endSec: 0.7, tracks: ['video'], code: expect.any(String), hint: expect.any(String) },
        content: [{ type: 'text', text: JSON.stringify(failure.programData) }],
      })
      configure([{ capability, mode: 'off' }])
      await expect(read(selected)).rejects.toThrow(/unavailable or changed/)
      expect(requests).toHaveLength(4)
    },
  )

  it('uses specialized transports, native multimodal endpoints, local OCR, and custom local STT', { timeout: 20_000 }, async () => {
    const capabilities = ['speech.synthesize', 'speech.transcribe', 'video.generate']
    const target = { provider: 'api_local', modelId: 'local' }
    configure(capabilities.map((capability) => ({ ...scope, capability, mode: 'model', target })))
    for (const capability of capabilities) expect(await inspectBackgroundCapability({ ...scope, capability, localOnly: true })).toMatchObject({ available: true, provider: 'api_local' })
    const bytes = Buffer.from('RIFF1234WAVE1234')
    const input = { data: { text: 'Hello', provider: 'evil', model: 'other', referenceAudioPath: 'private-file' }, localOnly: true, schema: undefined }
    await expect(run({ ...input, capability: 'speech.synthesize' })).resolves.toMatchObject({ files: [{ mimeType: 'audio/wav', bytes }] })
    await expect(run({ ...input, capability: 'speech.transcribe', media: [{ name: 'a.wav', mimeType: 'audio/wav', bytes }] })).resolves.toEqual({ text: 'caption' })
    await expect(run({ ...input, capability: 'video.generate' })).resolves.toMatchObject({ files: [{ mimeType: 'video/mp4' }] })
    expect(requests.map((r) => r.path)).toEqual(['/api_local/v1/audio/speech', '/api_local/v1/audio/transcriptions', '/api_local/v1/videos'])
    for (const { body } of requests) { expect(body).toContain('local'); expect(body).not.toMatch(/evil|private-file/u) }
    expect(getDb().prepare("SELECT capability, provider, model, requests FROM agent_usage_facts WHERE kind='modality' ORDER BY rowid").all()).toEqual(
      capabilities.map((capability) => ({ capability, provider: target.provider, model: 'local', requests: 1 })),
    )

    // Local OCR without sampling model
    requests.length = 0
    const ocrRoute = await inspectBackgroundCapability({ ...scope, capability: 'document.ocr', mediaTypes: ['image/png'] })
    const ocrPng = await sharp(Buffer.from('<svg width="680" height="140"><rect width="100%" height="100%" fill="white"/><text x="28" y="92" font-size="80" font-family="Arial" fill="black">HELLO WORLD</text></svg>')).png().toBuffer()
    const ocrAction = run({ capability: 'document.ocr', media: [{ name: 'sample.png', bytes: ocrPng, mimeType: 'image/png' }], schema: undefined })
    if (ocrRoute.available) {
      await expect(ocrAction).resolves.toMatch(/HELLO\s*WORLD/iu)
      expect(getDb().prepare("SELECT pages, requests FROM agent_usage_facts WHERE capability='document.ocr'").get()).toEqual({ pages: 1, requests: 0 })
    } else {
      expect(ocrRoute.reason).toBe('missing_ocr'); await expect(ocrAction).rejects.toThrow('missing_ocr')
    }
    expect(requests).toHaveLength(0)

    // Native audio & video parts on Google generateContent endpoint
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('fixture')
    const nativeTarget = { provider: 'api_native', modelId: 'gemini-3-flash-preview' }
    updateConfig((prev) => ({ providers: { ...prev.providers, [nativeTarget.provider]: { localRuntime: { engine: 'compatible', startup: 'connect' }, defaultModel: nativeTarget.modelId, modelAllowlist: [nativeTarget.modelId], openaiProtocol: 'google_generate_content', baseUrl: 'http://127.0.0.1:' + address.port + '/api_native/v1beta' } } }))
    configure([{ ...scope, capability: 'media.understand', mode: 'model', target: nativeTarget }])
    const media = [{ name: 'clip.mp4', mimeType: 'video/mp4', bytes: Buffer.from('000000106674797069736f6d00000000', 'hex') }, { name: 'sample.wav', mimeType: 'audio/wav', bytes }]
    expect(await inspectBackgroundCapability({ ...scope, capability: 'media.understand', mediaTypes: media.map((row) => row.mimeType) })).toMatchObject({ available: true })
    await expect(run({ capability: 'media.understand', media, instruction: 'Describe', schema: undefined })).resolves.toBe('native')
    for (const row of media) expect(requests[0].body).toContain(row.bytes.toString('base64'))
    await expect(run({ capability: 'media.understand', media })).resolves.toEqual({ keywords: ['native'] })
    expect(requests[1].body).toMatch(/response(?:Json)?Schema/iu)

    // Custom local STT workspace turn & explicit off
    configure([])
    const settings = loadConfig().voiceSettings
    try {
      updateConfig({ voiceSettings: { ...settings, speechToText: { execution: 'api_local', channelId: 'api_local', openaiModel: 'local' } } })
      expect(chatTurn().capabilityEntries.map((e) => e.name)).not.toContain('transcribe_media')
      expect(chatTurn(mocks.root).capabilityEntries.map((e) => e.name)).toContain('transcribe_media')
      const sttInput = { ...scope, capability: 'speech.transcribe', localOnly: true, mediaTypes: ['audio/wav'] }
      expect(await inspectBackgroundCapability(sttInput)).toMatchObject({ available: true, provider: 'api_local' })
      requests.length = 0
      await expect(run({ capability: 'speech.transcribe', media: [{ name: 'a.wav', mimeType: 'audio/wav', bytes }], localOnly: true, schema: undefined })).resolves.toEqual({ text: 'caption' })
      expect(requests.map((r) => r.path)).toEqual(['/api_local/v1/audio/transcriptions'])
      updateConfig({ voiceSettings: { ...settings, speechToText: { execution: 'off' } } })
      expect(chatTurn(mocks.root).capabilityEntries.map((e) => e.name)).not.toContain('transcribe_media')
      expect(await inspectBackgroundCapability(sttInput)).toMatchObject({ available: false, reason: 'disabled' })
    } finally { updateConfig({ voiceSettings: settings ?? {} }) }
  })

  it('discovers edit and image-conditioned workflows before the user supplies any files', ({ onTestFinished }) => {
    const provider = 'local-workflows'
    const config = loadConfig()
    const template = (slot: string) => ({
      protocol: 'comfyui' as const, version: 'v1', graph: {
        '1': { class_type: 'LoadImage', inputs: { image: 'placeholder.png' } },
        '2': { class_type: 'Test', inputs: { text: '', image: ['1', 0] } },
      },
      files: { [slot]: ['1', 'image'] as [string, string] },
      bindings: { prompt: ['2', 'text'] as [string, string] }, output: { node: '2' },
    })
    onTestFinished(() => { updateConfig({ providers: config.providers, imageGenerationSettings: config.imageGenerationSettings ?? {} }) })
    updateConfig({
      providers: { ...config.providers, [provider]: { baseUrl: config.providers.api_local!.baseUrl,
        localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'comfyui', generationModels: {
          edit: { enabled: true, kind: 'image-edit', media: template('reference0') },
          mesh: { enabled: true, kind: 'model3d', media: template('sourceImage') },
          video: { enabled: true, kind: 'video', media: template('reference0') },
        } } } },
      imageGenerationSettings: { execution: provider, channelId: provider, openaiModel: 'edit' },
    })
    expect(chatTurn(mocks.root).capabilityEntries.map(e => e.name)).toContain('generate_image')
    for (const [capability, modelId] of [['model3d.generate', 'mesh'], ['video.generate', 'video'], ['image.edit', 'edit']]) {
      const target = { provider, modelId }
      expect(modalityDestination(loadConfig(), capability, target)).toMatchObject({ provider, model: modelId })
      expect(modalityDestination(loadConfig(), capability, target, [])).toMatchObject({ reason: 'unsupported_input' })
      expect(modalityDestination(loadConfig(), capability, target, ['image/png'])).toMatchObject({ provider, model: modelId })
    }
    expect(requests).toHaveLength(0)
  })

  it('counts one model request for a ComfyUI upload, graph submission, history and download', async ({ onTestFinished }) => {
    const config = loadConfig()
    const provider = 'local-comfy'
    const target = { provider, modelId: 'edit' }
    const service = await import('../providers/local/generation-service')
    const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    onTestFinished(() => {
      ready.mockRestore()
      updateConfig({ providers: config.providers })
    })
    updateConfig({ providers: { ...config.providers, [provider]: {
      baseUrl: config.providers.api_local!.baseUrl,
      localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai', generationModels: {
        edit: { kind: 'image-edit', enabled: true, media: { protocol: 'comfyui', version: 'v1', graph: {
          1: { class_type: 'LoadImage', inputs: { image: 'old.png' } },
          2: { class_type: 'Edit', inputs: { image: ['1', 0], text: '' } },
          3: { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
        }, files: { reference0: ['1', 'image'] }, bindings: { prompt: ['2', 'text'] }, output: { node: '3' } } },
      } },
    } } })
    configure([{ ...scope, capability: 'image.edit', mode: 'model', target, localOnly: true }])
    const media = [{ name: 'private.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex'), mimeType: 'image/png' }]
    await expect(run({ capability: 'image.edit', data: { prompt: 'fix' }, schema: undefined, media }))
      .resolves.toMatchObject({ files: [{ mimeType: 'image/png' }] })
    expect(requests.map(row => row.path)).toEqual(['/api_local/v1/upload/image', '/api_local/v1/prompt',
      '/api_local/v1/history/edit', '/api_local/v1/view?filename=done.png&subfolder=&type=output'])
    expect(requests[0].body).not.toContain('private.png')
    expect(requests[0].body).toContain('name="image"')
    expect(JSON.parse(requests[1].body).prompt['1'].inputs.image).toBe('input.png')
    expect(readAgentUsageInDatabase(getDb(), { provider })).toMatchObject({ backgroundRequests: 1, retries: 0 })
  })

  it('pins local video conditioning for plugin-owned files and ordered background uploads', async ({ onTestFinished }) => {
    const original = loadConfig()
    const provider = 'local-test-vllm'
    const target = { provider, modelId: 'clip' }
    const service = await import('../providers/local/generation-service')
    const ready = vi.spyOn(service, 'ensureGenerationService').mockResolvedValue()
    const lifetime = new AbortController()
    onTestFinished(() => {
      lifetime.abort()
      ready.mockRestore()
      updateConfig({ providers: original.providers })
    })
    updateConfig({ providers: { ...original.providers, [provider]: {
      baseUrl: original.providers.api_local!.baseUrl, localRuntime: { engine: 'generation', startup: 'connect',
        generationProtocol: 'openai', generationModels: {
          clip: { kind: 'video', enabled: true, media: { protocol: 'vllm-videos', mode: 'async' } },
        } },
    } } })
    const capability = 'video.generate'
    const installationId = 'clip-consumer'
    configure([{ installationId, capability, mode: 'model', localOnly: true, target }])
    const page = new ExtensionModalityBridge(mocks.root, installationId, 'doc', ['video'], lifetime.signal, () => {})
    const video = { mimeType: 'video/mp4', name: 'private.mp4', bytes: Buffer.from('000000106674797069736f6d00000000', 'hex') }
    const image = { mimeType: 'image/png', name: 'private.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') }
    const { writePluginMedia } = await import('./extension-plugin-service-bridge')
    const clip = await writePluginMedia(mocks.root, installationId, video.bytes, video.mimeType, () => {})
    const data = { prompt: 'test', numFrames: 121, steps: 18, guidanceScale: 1.25 }
    const call = (file: string) => page.request({ type: 'modality:video-generate', request: { ...data, referenceVideoMediaFiles: [file] } })
    await expect(call('../private.mp4')).rejects.toThrow()
    await expect(call(clip.fileName)).resolves.toMatchObject({ mimeType: 'video/mp4' })
    await expect(run({ installationId, capability, data, schema: undefined, media: [video, image] }))
      .resolves.toMatchObject({ files: [{ mimeType: 'video/mp4' }] })
    expect(requests).toHaveLength(2)
    expect(requests[0].body).toContain('name="input_reference"')
    expect(requests[1].body.match(/name="input_references"/gu)).toHaveLength(2)
    expect(requests[1].body.indexOf('video/mp4')).toBeLessThan(requests[1].body.indexOf('image/png'))
    for (const { path, body } of requests) {
      expect(path).toBe('/api_local/v1/videos')
      expect(body).not.toContain('private')
      for (const [key, value] of Object.entries({ num_frames: 121, num_inference_steps: 18, guidance_scale: 1.25 })) {
        expect(body).toContain('name="' + key + '"\r\n\r\n' + value + '\r\n')
      }
    }
  })

  it('uses the same operation options and pinned destination for page and background generation', async () => {
    const original = loadConfig()
    const installationId = 'studio'
    const lifetime = new AbortController()
    const page = new ExtensionModalityBridge(mocks.root, installationId, 'doc', ['image', 'video'], lifetime.signal, () => {})
    const image = { provider: 'openai', modelId: 'gpt-image-2.6-flare' }
    const video = { provider: 'api_local', modelId: 'local' }
    const background = (capability: string, data: unknown, media?: CapabilityExecution['media']) =>
      run({ installationId, taskId: 'clip', capability, data, media, schema: undefined, localOnly: true })
    const extra = { provider: 'evil', channelId: 'evil', firstFramePath: 'private-file', outputPath: 'private-file', apiKey: 'secret' }
    try {
      // Keep the built-in provider ID but bind it to the local fixture, with no account or credential.
      updateConfig({
        providers: { ...original.providers, openai: { localRuntime: { engine: 'compatible', startup: 'connect' }, baseUrl: original.providers.api_local!.baseUrl, defaultModel: image.modelId } },
        imageGenerationSettings: { execution: 'auto', parameters: [
          { channelId: image.provider, model: 'different', values: { quality: 'medium' } },
          { channelId: image.provider, model: image.modelId, values: { quality: 'low', size: '1536x1024' } },
        ] },
        videoGenerationSettings: { execution: 'auto', parameters: [
          { channelId: 'another', model: video.modelId, values: { durationSec: 10 } },
          { channelId: video.provider, model: video.modelId, values: { durationSec: 8, generateAudio: true } },
        ] },
      })
      configure(['image.generate', 'image.edit', 'video.generate'].map(capability => ({
        installationId, capability, mode: 'model', localOnly: true, target: capability === 'video.generate' ? video : image,
      })))
      const input = { ...extra, prompt: 'coast', size: '1024x1024', quality: 'high', outputFormat: 'png', background: 'opaque' }
      await expect(page.request({ type: 'modality:image-generate', request: input })).resolves.toMatchObject({ mimeType: 'image/png' })
      await expect(background('image.generate', { ...input, model: 'evil' })).resolves.toMatchObject({ files: [{ mimeType: 'image/png' }] })
      for (const { path, body } of requests) {
        expect(path).toBe('/api_local/v1/images/generations')
        expect(JSON.parse(body)).toEqual({ model: image.modelId, prompt: 'coast', n: 1, size: input.size, quality: input.quality, output_format: 'png', background: 'opaque' })
      }
      expect(requests).toHaveLength(2)
      const reference = { bytes: Buffer.from('89504e470d0a1a0a', 'hex'), name: 'coast.png', mimeType: 'image/png' }
      await expect(background('image.edit', input, [reference])).resolves.toMatchObject({ files: [{ mimeType: 'image/png' }] })
      expect(requests[2].path).toBe('/api_local/v1/images/edits')
      expect(requests[2].body).toContain('name="quality"\r\n\r\nhigh')
      for (const invalid of [{ operation: 'upscale' }, { operation: 'svg_layering' }, { layerCount: 4 }, { recoverStep: 'latest' }]) {
        await expect(page.request({ type: 'modality:image-generate', request: { ...input, ...invalid } })).rejects.toThrow()
        await expect(background('image.generate', { ...input, ...invalid })).rejects.toThrow('unsupported_input')
      }
      await expect(page.request({ type: 'modality:video-generate', request: { prompt: 'sunset', model: 'other' } })).rejects.toThrow()
      expect(requests).toHaveLength(3)
      const clip = { ...extra, prompt: 'sunset', durationSec: 6, resolution: '720p', aspectRatio: '9:16', generateAudio: false, seed: 0, fps: 24 }
      await expect(page.request({ type: 'modality:video-generate', request: clip })).resolves.toMatchObject({ mimeType: 'video/mp4' })
      await expect(background('video.generate', { ...clip, model: 'evil' })).resolves.toMatchObject({ files: [{ mimeType: 'video/mp4' }] })
      for (const { path, body } of requests.slice(3)) {
        expect(path).toBe('/api_local/v1/videos')
        for (const [key, value] of Object.entries({ seconds: 6, model: 'local', size: '720p', aspect_ratio: '9:16', generate_audio: false, seed: 0, fps: 24 })) {
          expect(body).toContain('name="' + key + '"\r\n\r\n' + value + '\r\n')
        }
      }
      for (const { body } of requests) expect(body).not.toMatch(/evil|private-file|secret/u)
      await expect(background('video.generate', { ...clip, durationSec: '6' })).rejects.toThrow()
      await expect(background('image.generate', { ...input, outputFormat: 'webm' })).rejects.toThrow()
      expect(requests).toHaveLength(5)

      // No explicit values in the next request. No stale overrides or parameters for a different target.
      const plain = { prompt: 'railway' }
      await page.request({ type: 'modality:image-generate', request: plain })
      await background('image.generate', plain)
      for (const { body } of requests.slice(5, 7)) {
        expect(JSON.parse(body)).toEqual({ model: image.modelId, prompt: plain.prompt, n: 1, size: '1536x1024', quality: 'low' })
      }
      await page.request({ type: 'modality:video-generate', request: plain })
      await background('video.generate', plain)
      for (const { body } of requests.slice(7)) {
        expect(body).toContain('name="seconds"\r\n\r\n8\r\n')
        expect(body).toContain('name="generate_audio"\r\n\r\ntrue\r\n')
        expect(body).not.toMatch(/name="(?:seed|fps|size|aspect_ratio)"/u)
      }
      configure([{ capability: 'video.generate', mode: 'off' }])
      await expect(page.request({ type: 'modality:video-generate', request: clip })).rejects.toMatchObject({ code: 'not_configured' })
      await expect(background('video.generate', clip)).rejects.toThrow('disabled')
      expect(requests).toHaveLength(9)
    } finally {
      lifetime.abort()
      updateConfig({ providers: original.providers, imageGenerationSettings: original.imageGenerationSettings ?? {},
        videoGenerationSettings: original.videoGenerationSettings ?? {} })
    }
  })

  it('validates transcription timelines and shares specialized STT options across background task and modalityV1 page', async () => {
    const text = '今天讨论产品规划'
    const segments = [{ text: '今天', startMs: 1250, endMs: 3800 }, { text: '讨论产品规划', startMs: 3800, endMs: 5000, speaker: 'A' }]
    for (const bad of [undefined, [], [{ text: '', startMs: 0, endMs: 1 }], [{ text: 'a', startMs: -1, endMs: 1 }], [{ text: 'a', startMs: 2, endMs: 1 }], [{ text: 'a', startMs: 0, endMs: '1' }], [{ text: 'a', startMs: 0 }], [{ text: 'a', start: 0, end: 1 }], [{ text: 'a', startMs: 0, endMs: 10, speaker: 2 }]]) {
      expect(() => parseTranscription({ text, segments: bad }, 'segment')).toThrow()
    }
    const audio = Buffer.from('RIFF1234WAVE1234')
    transcriptionPayload = {
      text, segments: [{ text: '今天', start: 1.25, end: 3.8 }, { text: '讨论产品规划', start: 3.8, end: 5, speaker: 'A' }],
      words: [{ word: '今天', start: 0, end: 1.25, speaker: 'B' }], acousticEvents: [{ kind: 'MUSIC', startMs: 0, endMs: 500 }],
    }
    const prevVoice = loadConfig().voiceSettings
    const lifetime = new AbortController()
    try {
      updateConfig({ voiceSettings: { ...prevVoice, speechToText: { execution: 'api_local', channelId: 'api_local', openaiModel: 'local' } } })
      const page = new ExtensionModalityBridge(mocks.root, 'app', 'doc', ['stt'], lifetime.signal, () => {})
      const data = { language: 'zh', vocabulary: ['规划'], timestamps: 'segment' }
      const receipt = { text, segments, words: [{ word: '今天', startMs: 0, endMs: 1250, speaker: 'B' }], acousticEvents: [{ kind: 'MUSIC', startMs: 0, endMs: 500 }] }
      const runStt = (options: unknown) => run({ capability: 'speech.transcribe', instruction: 'Transcribe', taskId: 'caption', installationId: 'app', data: options, signal: lifetime.signal, media: [{ name: 'sample.wav', bytes: audio, mimeType: 'audio/wav' }], schema: undefined })
      const transcribe = (options: object) => page.request({ type: 'modality:stt-transcribe', request: { ...options, base64Audio: audio.toString('base64'), mimeType: 'audio/wav' } })
      await expect(runStt(data)).resolves.toEqual(receipt)
      await expect(transcribe(data)).resolves.toEqual(receipt)
      await expect(runStt({ ...data, timestamps: 'word' })).resolves.toEqual(receipt)
      expect(requests).toHaveLength(3)
      for (const [index, req] of requests.entries()) {
        expect(req.path).toContain('/audio/transcriptions')
        expect(req.body).toContain(index === 2 ? 'word' : 'segment')
        expect(req.body).toContain('规划'); expect(req.body).toContain('zh')
      }
      await expect(runStt({ timestamps: 'bad' })).rejects.toThrow('invalid_transcription_timestamps')
      await expect(transcribe({ timestamps: 'bad' })).rejects.toThrow()
      expect(requests).toHaveLength(3)
      transcriptionPayload = { text }
      await expect(runStt({})).resolves.toEqual({ text })
      await expect(runStt(data)).rejects.toThrow('missing_transcription_timeline')
      await expect(transcribe(data)).rejects.toThrow()
      transcriptionPayload = { text, segments: [segments[0], { text: 'bad', start: null, end: 3.8 }] }
      await expect(runStt(data)).rejects.toThrow('invalid_transcription_time')
      lifetime.abort()
      await expect(runStt(data)).rejects.toThrow()
      await expect(transcribe(data)).rejects.toThrow()
    } finally {
      lifetime.abort()
      updateConfig({ voiceSettings: prevVoice ?? {} })
    }
  })

  it('keeps vision admission consistent across chat and background, verifies tool evidence, and enforces model governance policies', async () => {
    const capability = 'media.understand'
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    const media = [{ bytes, mimeType: 'image/png', name: 'pixel.png' }]
    const revisions = new Set<string>()
    try {
      for (const rule of [undefined, { capability: 'unsupported' }, { capability: 'supported', mediaTypes: ['image/jpeg'] }, { capability: 'supported', mediaTypes: [] }, { capability: 'supported', mediaTypes: ['image/png'] }] satisfies (ProviderVisionOverride | undefined)[]) {
        requests.length = 0; setVision(rule)
        const allowed = rule === undefined || !!rule.mediaTypes?.some((v) => v === 'image/png')
        expect(chatTurn().providerImageMediaTypes?.includes('image/png') ?? false).toBe(allowed)
        const inspection = await inspectBackgroundCapability({ ...scope, capability, mediaTypes: ['image/png'] })
        expect(requests).toHaveLength(0); expect(inspection.available).toBe(allowed); revisions.add(inspection.revision)
        if (allowed) { await expect(run({ capability, media })).resolves.toEqual({ keywords: ['river'] }); expect(requests[0].body).toContain(bytes.toString('base64')) }
        else { await expect(run({ capability, media })).rejects.toThrow('unsupported_input'); expect(requests).toHaveLength(0) }
      }
      expect(revisions.size).toBe(5)
      requests.length = 0
      await expect(run({ capability, media, select: () => setVision({ capability: 'unsupported' }) })).rejects.toThrow()
      expect(requests).toHaveLength(0)
    } finally { setVision() }

    // Two-turn tool probe persistence
    requests.length = 0
    const target = resolveApiProviderConfig(a.provider, modelId, loadConfig())!
    const identity = createProviderStructuredToolsIdentity({ provider: a.provider, model: modelId, endpoint: target.baseUrl })
    expect(readProviderStructuredToolsCapability(identity).structuredToolsAvailability).toBe('unknown')
    await expect(verifyProviderModel(target)).resolves.toMatchObject({ ok: true, toolCalled: true, toolResultConsumed: true })
    expect(requests.map((r) => r.path)).toEqual(Array(2).fill('/original/v1/chat/completions'))
    expect(readProviderStructuredToolsCapability(identity).structuredToolsAvailability).toBe('available')
    resetProviderStructuredToolsCapabilityMemoryForTest()
    expect(readProviderStructuredToolsCapability(identity).structuredToolsAvailability).toBe('available')
    expect(readAgentUsageInDatabase(getDb(), { operation: 'model_test' })).toMatchObject({ operations: 1, measuredRequests: 2, unmeasuredRequests: 0, totalTokens: 26 })

    // Exact-model governance settings, approval & media bytes enforcement
    const readA = () => governProviderModel({ action: 'inspect', provider: a.provider, model: modelId })
    const svc = new ProviderManagementService({ changed: vi.fn(), readSelection: vi.fn(), selectModel: vi.fn() })
    const inspect = await readA()
    const approve = vi.fn().mockResolvedValueOnce({ approved: false }).mockResolvedValue({ approved: true })
    const ctx = { sessionId: 's', invocationId: 'i', assertCurrent() {}, approve }
    const overrides = { tools: 'unsupported', strictJson: 'supported', video: 'supported', imageRequestMaxBytes: 20 }
    const action = { provider: a.provider, model: modelId, action: 'save', overrides, revision: inspect.revision, contextWindow: 32000 }
    try {
      expect((await svc.execute(action, ctx)).status).toBe('blocked')
      expect((await readA()).overrides).toEqual({})
      expect((await svc.execute(action, ctx)).status).toBe('completed')
      expect(await readA()).toMatchObject({ overrides, contextOverride: 32000, contextWindow: 30400, effective: { tools: 'unsupported', strictJson: 'supported', video: 'unsupported' } })
      expect((await governProviderModel({ provider: b.provider, model: modelId, action: 'inspect' })).overrides).toEqual({})
      expect((await governProviderModel({ provider: a.provider, model: modelId + '-other', action: 'inspect' })).overrides).toEqual({})
      expect(chatTurn(mocks.root).capabilityEntries).toHaveLength(0)
      await expect(governProviderModel(action)).rejects.toThrow('provider_changed_since_review')
      requests.length = 0
      await expect(run({ capability, media })).rejects.toThrow(); expect(requests).toHaveLength(0)
      await run(); expect(requests[0].body).toContain('json_schema')
    } finally {
      svc.dispose()
      const restored = await governProviderModel({ provider: a.provider, model: modelId, action: 'save', overrides: {}, contextWindow: null, revision: (await readA()).revision })
      expect(restored.overrides).toEqual({}); expect(restored.contextOverride).toBeUndefined()
    }
  })

  it('observes supplied facts, schedules automatic tests with budgets, deduplicates/fences probes, and classifies diagnostics', async () => {
    // Observation & manual inconclusive probe
    const targetB = { provider: b.provider, model: modelId }
    const readB = () => governProviderModel({ ...targetB, action: 'inspect' })
    configure([{ ...scope, mode: 'model', target: b }])
    const { revision: revB } = await readB()
    await governProviderModel({ ...targetB, action: 'clear', revision: revB })
    await run()
    expect((await readB()).evidence).toEqual([expect.objectContaining({ source: 'observed', item: 'inference', status: 'accepted' })])
    await governProviderModel({ ...targetB, action: 'observe', enabled: false, revision: revB })
    await governProviderModel({ ...targetB, action: 'clear', revision: revB })
    await run(); expect((await readB()).evidence).toEqual([])
    expect((await governProviderModel({ ...targetB, action: 'verify', item: 'inference', revision: revB })).evidence).toEqual([expect.objectContaining({ source: 'manual', item: 'inference', status: 'inconclusive' })])
    await governProviderModel({ ...targetB, action: 'observe', enabled: true, revision: revB })

    // Automatic schedule on exact changed target with persisted budget
    requests.length = 0
    const targetC = { provider: c.provider, model: modelId }
    const readC = () => governProviderModel({ ...targetC, action: 'inspect' })
    const saveC = async (image?: string) => governProviderModel({ ...targetC, action: 'save', overrides: { image }, revision: (await readC()).revision })
    let stopC = observeModelPolicyChanges()
    try {
      await saveC('supported')
      await governProviderModel({ ...targetC, action: 'schedule', policy: { item: 'tools', trigger: 'changed', localOnly: true, requests: 2 }, revision: (await readC()).revision })
      await governProviderModel({ ...targetC, model: 'other', action: 'save', overrides: { tools: 'unsupported' }, revision: (await governProviderModel({ ...targetC, model: 'other', action: 'inspect' })).revision })
      expect(requests).toHaveLength(0)
      await saveC('unsupported')
      await vi.waitFor(async () => expect(await readC()).toMatchObject({ testing: false, spent: 2, evidence: expect.arrayContaining([expect.objectContaining({ source: 'automatic', item: 'tools', status: 'verified' })]) }))
      expect(requests.map((r) => r.path)).toEqual(Array(2).fill('/task-c/v1/chat/completions'))
      stopC(); stopC = observeModelPolicyChanges()
      await saveC('supported'); expect((await readC()).blocked).toBe('usage_budget')
      expect(readAgentUsageInDatabase(getDb(), { operation: 'model_auto_test' })).toMatchObject({ operations: 1, measuredRequests: 2 })
      await governProviderModel({ ...targetC, action: 'schedule', revision: (await readC()).revision, policy: null })
      await saveC(); expect(requests).toHaveLength(2)
    } finally { stopC() }

    // Concurrent dedupe, cancel & clear fencing
    requests.length = 0
    const targetA = { provider: a.provider, model: modelId }
    const readA = () => governProviderModel({ ...targetA, action: 'inspect' })
    const { revision: revA } = await readA()
    const trial = () => governProviderModel({ ...targetA, action: 'verify', item: 'tools', revision: revA })
    const reset = () => governProviderModel({ ...targetA, action: 'clear', revision: revA })
    await reset(); await Promise.all([trial(), trial()]); expect(requests).toHaveLength(2)
    await reset(); reply = 'no tools'; await trial(); expect((await readA()).evidence).toEqual([expect.objectContaining({ item: 'tools', status: 'inconclusive' })])
    await reset(); reply = 'normal'; onRequest = () => { void governProviderModel({ ...targetA, action: 'stop', revision: revA }) }
    await expect(trial()).rejects.toThrow(); expect((await readA()).evidence).toEqual([expect.objectContaining({ item: 'tools', status: 'cancelled' })])
    await reset(); onRequest = () => { clearAgentUsageInDatabase(getDb()) }
    await trial().catch(() => undefined); expect((await readA()).evidence).toEqual([])
    expect(readAgentUsageInDatabase(getDb(), { operation: 'model_test' })).toMatchObject({ operations: 0, measuredRequests: 0 })
    onRequest = () => { void reset() }; await trial(); expect((await readA()).evidence).toEqual([])
    onRequest = undefined

    // Automatic testing off for new targets until enabled
    requests.length = 0
    const newTarget = { provider: b.provider, model: 'other-model' }
    const readNew = () => governProviderModel({ ...newTarget, action: 'inspect' })
    const stopNew = observeModelPolicyChanges()
    const setEnabled = (enabled: boolean) => updateConfig((app) => ({ providers: { ...app.providers, [b.provider]: { ...app.providers[b.provider], modelAllowlist: enabled ? [modelId, 'other-model'] : [modelId] } } }))
    try {
      const saved = await governProviderModel({ ...newTarget, action: 'schedule', revision: (await readNew()).revision, policy: { trigger: 'added', requests: 1, localOnly: true, item: 'inference' } })
      await governProviderModel({ ...newTarget, action: 'save', overrides: { tools: 'unsupported' }, revision: saved.revision })
      expect(requests).toHaveLength(0)
      reply = 'ready'; setEnabled(true)
      await vi.waitFor(async () => expect((await readNew()).evidence).toContainEqual(expect.objectContaining({ source: 'automatic', item: 'inference', status: 'verified' })))
      setEnabled(false); setEnabled(true)
      expect((await readNew()).blocked).toBe('usage_budget'); expect(requests).toHaveLength(1)
    } finally {
      await governProviderModel({ ...newTarget, action: 'schedule', revision: (await readNew()).revision, policy: null })
      stopNew(); setEnabled(false)
    }

    // Strict JSON, image content, rate-limit, rejected, verified & 8-day expiry
    requests.length = 0
    const diag = { provider: b.provider, model: 'diagnostic-model' }
    const readDiag = () => governProviderModel({ ...diag, action: 'inspect' })
    const savedDiag = await governProviderModel({ ...diag, action: 'save', overrides: { strictJson: 'supported' }, revision: (await readDiag()).revision })
    const probe = (item: string) => governProviderModel({ ...diag, action: 'verify', item, revision: savedDiag.revision })
    reply = '{"result":"ready"}'; expect((await probe('strictJson')).evidence).toContainEqual(expect.objectContaining({ item: 'strictJson', status: 'verified' }))
    reply = 'inspect image'; expect((await probe('image/png')).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ item: 'image/png', status: 'verified' }), expect.objectContaining({ item: 'image/png:input', status: 'accepted' })]))
    reply = 'unexpected'; expect((await probe('image/jpeg')).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ item: 'image/jpeg', status: 'inconclusive' }), expect.objectContaining({ item: 'image/jpeg:input', status: 'accepted' })]))
    reply = 'limited'; const limited = await probe('tools'); expect(limited.evidence).toContainEqual(expect.objectContaining({ item: 'tools', status: 'temporary', reason: 'rate_limit' })); expect(JSON.stringify(limited)).not.toContain('private diagnostic')
    reply = 'rejected'; expect((await probe('tools')).evidence).toContainEqual(expect.objectContaining({ item: 'tools', status: 'rejected', reason: 'tools_rejected' }))
    reply = 'normal'; expect((await probe('tools')).evidence).toContainEqual(expect.objectContaining({ item: 'tools', status: 'verified' }))
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 8 * 86_400_000)
    try { expect((await readDiag()).evidence.every((row) => row.expired)).toBe(true) } finally { vi.restoreAllMocks() }
  })

  it('retains a plugin-only local constraint through both initial and rotated agent dispatch', async () => {
    const { guardExtensionModel } = await import('./extension-agent-inference')
    const routing = parseAuxiliarySettings({
      groups: [], tasks: {}, default: { mode: 'original' },
      routes: [{ capability: 'text.generate', installationId: 'book', mode: 'inherit', localOnly: true }],
    })
    const local = resolveApiProviderConfig(a.provider, modelId, loadConfig())!
    const remote = { ...local, baseUrl: 'https://remote.invalid/v1' }
    const select = vi.fn(() => ({ reason: 'fixed' as const, credentialId: 'one', config: local }))
    const bound = guardExtensionModel({ ...local, credentialRouting: { select } }, routing, 'book')
    expect(bound.localOnly).toBe(true)
    expect(bound.credentialRouting?.select([])?.config.localOnly).toBe(true)
    select.mockReturnValue({ reason: 'fixed', credentialId: 'two', config: remote })
    expect(bound.credentialRouting?.select([])).toBeNull()
    expect(() => guardExtensionModel(remote, routing, 'book')).toThrow('auxiliary_route_revoked')
    expect(guardExtensionModel(remote, routing, 'other')).toBe(remote)
  })

  it('does not send a local-only automatic probe to an Ollama cloud alias', async () => {
    const target = { provider: 'test-ollama', model: 'remote-alias:latest' }
    const loopback = new URL(resolveApiProviderConfig(a.provider, modelId, loadConfig())!.baseUrl!).origin
    updateConfig(app => ({ providers: { ...app.providers, [target.provider]: {
      baseUrl: loopback + '/v1', defaultModel: target.model,
      localRuntime: { engine: 'ollama', startup: 'connect' },
    } } }))
    const read = () => governProviderModel({ ...target, action: 'inspect' })
    const transport = vi.spyOn(net, 'fetch').mockImplementation(async url => {
      if (String(url) !== loopback + '/api/tags') return new Response(null, { status: 400 })
      return Response.json({ models: [{ name: target.model, remote_host: 'https://remote.invalid' }] })
    })
    const stop = observeModelPolicyChanges()
    try {
      const initial = await read()
      const policy = { item: 'inference', trigger: 'changed', requests: 1, localOnly: true }
      await governProviderModel({ ...target, action: 'schedule', policy, revision: initial.revision })
      await governProviderModel({ ...target, action: 'save', overrides: { image: 'unsupported' }, revision: initial.revision })
      await vi.waitFor(async () => expect(await read()).toMatchObject({ testing: false, spent: 1 }))
      expect(transport.mock.calls.map(([url]) => String(url))).toEqual([loopback + '/api/tags'])
    } finally {
      stop()
      transport.mockRestore()
      await governProviderModel({ ...target, action: 'schedule', revision: (await read()).revision, policy: null })
      clearAgentUsageInDatabase(getDb())
    }
  })

  it('uses none for both official OpenAI Chat tool probe requests and leaves text probes unchanged', async () => {
    const loopback = resolveApiProviderConfig(a.provider, modelId, loadConfig())!.baseUrl
    const transport = vi.spyOn(net, 'fetch').mockImplementation((url, init) => {
      expect(String(url)).toBe('https://api.openai.com/v1/chat/completions')
      return fetch(loopback + '/chat/completions', init)
    })
    const config = { provider: 'openai', apiKey: 'fixture', model: 'gpt-5.6-sol', openaiProtocol: 'chat_completions' as const }
    try {
      await expect(verifyProviderModel(config)).resolves.toMatchObject({ ok: true, toolCalled: true, toolResultConsumed: true })
      expect(requests).toHaveLength(2)
      for (const { body } of requests) expect(JSON.parse(body)).toMatchObject({
        model: config.model, reasoning_effort: 'none', tools: [{ function: { name: 'hbs_probe' } }],
      })
      reply = 'ready'
      await expect(verifyProviderModel(config, undefined, { item: 'inference' })).resolves.toMatchObject({ ok: true })
      expect(JSON.parse(requests[2].body)).not.toHaveProperty('reasoning_effort')
    } finally {
      transport.mockRestore()
      clearAgentUsageInDatabase(getDb())
    }
  })
})

describe('background executor state machine, recovery, and budget isolation', () => {
  let db: BackgroundStore, reg: Registration, run: Run
  const data = { text: 'Chapter 1' }
  const source = { objectId: 'object', revision: 1, digest: '1', media: [], data }
  const request = {
    id: 'task', appId: 'app', version: '1', title: 'Title', description: 'Read', triggers: ['event', 'manual', 'schedule'],
    inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false },
    capability: 'text.extract', instruction: 'Extract', outputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
  }
  const service = { server: 'store', start: 'start', query: 'query', cancel: 'cancel', resume: 'resume' }
  const job = { status: 'needs_inference', data, stepId: 'n', jobId: 'job' }
  const response = (structuredContent: unknown) => ({ structuredContent })
  const read = () => db.run(reg.binding, run.id)!

  function setup(extra: Record<string, unknown> = {}) {
    if (reg) abortBinding(db, reg.binding)
    db.db.close()
    db = new BackgroundStore(new Database(':memory:'))
    const definition = parseBackgroundTask({ ...request, ...extra })
    mocks.installations.mockReturnValue([{
      installed: true, enabled: true, id: 'installation', lineage: 'fixture-owner', generation: 1,
      manifest: { id: 'pkg', name: 'Package', contributes: { apps: [{ id: 'app', capabilities: { backgroundTasksV1: 'read-write' } }], backgroundTasks: [definition] } },
    }])
    reg = registrations()[0]
    db.savePlan({ owner: grantOwner(reg), binding: reg.binding, installationId: 'installation', taskId: 'task', revision: 1, allowed: definition.triggers, paused: false, notify: true, localOnly: false })
    db.put(reg.binding, source)
    run = db.enqueue(reg.binding, source, 'event')!
  }

  beforeEach(() => {
    mocks.mode = 'executor'
    vi.resetAllMocks()
    db = new BackgroundStore(new Database(':memory:'))
    mocks.inspect.mockResolvedValue({ available: true, revision: 'model' })
    mocks.compute.mockResolvedValue({ name: 'Ada' })
    mocks.notify.mockResolvedValue(undefined)
  })

  afterEach(() => {
    if (reg) abortBinding(db, reg.binding)
    db.db.close()
    mocks.mode = 'real'
  })

  it('claims revisions atomically, prevents duplicate notification/text copies, and ignores late replies after cancellation', async () => {
    setup()
    expect(db.pendingSources(reg.binding)).toEqual([])
    expect(db.enqueue(reg.binding, source, 'manual')).toBeUndefined()
    expect(db.enqueue(reg.binding, source, 'schedule')).toBeUndefined()
    await Promise.all([execute(db, reg, run.id), execute(db, reg, run.id)])
    expect(read()).toMatchObject({ status: 'ready', result: { name: 'Ada' }, notified: true })
    expect(mocks.service).not.toHaveBeenCalled(); expect(mocks.compute).toHaveBeenCalledTimes(1)
    await execute(new BackgroundStore(db.db), reg, run.id)
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(() => db.put(reg.binding, { ...source, digest: 'forged' })).toThrow()
    expect(JSON.stringify(db.sources(reg.binding))).not.toContain('Chapter 1')
    db.put(reg.binding, source); expect(db.enqueue(reg.binding, source, 'manual')).toBeUndefined()

    // Late model reply ignored after cancel
    let complete!: (value: unknown) => void
    mocks.compute.mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    const s2 = { ...source, objectId: 'object-2' }
    db.put(reg.binding, s2); run = db.enqueue(reg.binding, s2, 'event')!
    const started = execute(db, reg, run.id)
    await vi.waitFor(() => expect(mocks.compute).toHaveBeenCalledTimes(2))
    interrupt(db, reg, read(), 'cancelled')
    complete({ name: 'late' }); await started
    expect(read().status).toBe('cancelled'); expect(read().result).toBeUndefined()
  })

  it('restores dispatched jobs by query, persists delivery receipts, avoids replaying media dispatches, and guards service contracts', async () => {
    setup({ service })
    db.update(run, { status: 'submitting' })
    mocks.service.mockRejectedValueOnce(Error('disconnect')).mockResolvedValueOnce(response({ status: 'completed', result: 'ok' }))
    await execute(db, reg, run.id); expect(read().status).toBe('unknown')
    await execute(db, reg, run.id); expect(mocks.service).toHaveBeenCalledTimes(1)
    await execute(db, reg, run.id, 'check'); expect(read().status).toBe('completed')
    expect(mocks.service.mock.calls.map(([req]) => req.tool)).toEqual(['query', 'query'])

    // Delivery receipt reuse after lost ack
    mocks.service.mockReset(); mocks.compute.mockClear()
    const s2 = { ...source, objectId: 'delivery-2' }; db.put(reg.binding, s2); run = db.enqueue(reg.binding, s2, 'event')!
    const receipts = new Set<string>()
    mocks.service.mockResolvedValueOnce(response(job)).mockImplementation(async (req) => {
      const { deliveryId, result } = req.args
      expect(read().computed).toEqual(result); expect(req.tool).toBe('resume')
      if (!receipts.has(deliveryId)) { receipts.add(deliveryId); throw Error('lost acknowledgement') }
      return response({ status: 'completed', deliveryId, result })
    })
    await execute(db, reg, run.id); expect(read()).toMatchObject({ status: 'failed', reason: 'delivery_failed' })
    await execute(new BackgroundStore(db.db), reg, run.id, 'retry')
    expect(read().status).toBe('completed'); expect(receipts.size).toBe(1); expect(mocks.compute).toHaveBeenCalledTimes(1)

    // Restart persisted delivering state without model request
    mocks.service.mockReset(); mocks.compute.mockClear()
    const s3 = { ...source, objectId: 'delivery-3' }; db.put(reg.binding, s3); run = db.enqueue(reg.binding, s3, 'event')!
    db.update(run, { status: 'delivering', computed: { name: 'Ada' }, stepId: 'n', jobId: 'job', deliveryId: 'receipt' })
    mocks.service.mockResolvedValue(response({ status: 'completed', result: true, deliveryId: 'receipt' }))
    await execute(db, reg, run.id)
    expect(mocks.compute).not.toHaveBeenCalled(); expect(mocks.service).toHaveBeenCalledWith(expect.objectContaining({ tool: 'resume' })); expect(read().status).toBe('completed')

    // Never replay interrupted media capabilities
    for (const capability of ['image.generate', 'video.generate', 'speech.synthesize']) {
      mocks.compute.mockClear(); setup({ capability }); db.update(run, { status: 'computing' })
      await execute(db, reg, run.id); expect(read().status).toBe('unknown'); expect(mocks.compute).not.toHaveBeenCalled()
    }
  })

  it('rejects repeated steps, invalid inputs, budget blocks, route drift, stale polling, and corrupt rows', async () => {
    setup({ service })
    mocks.service.mockResolvedValue(response(job))
    await execute(db, reg, run.id)
    expect(read().status).toBe('failed'); expect(mocks.compute).toHaveBeenCalledTimes(1); expect(mocks.service).toHaveBeenCalledTimes(2); expect(mocks.notify).not.toHaveBeenCalled()

    // Invalid input / forged tool
    mocks.service.mockReset(); mocks.compute.mockClear(); setup({ service })
    mocks.service.mockResolvedValue(response({ ...job, data: { filePath: '/secret' }, tool: 'run' }))
    await execute(db, reg, run.id); expect(mocks.compute).not.toHaveBeenCalled(); expect(mocks.service).toHaveBeenCalledTimes(1)

    // Budget isolation & schema validation
    mocks.service.mockReset(); mocks.compute.mockClear(); setup({ service })
    mocks.service.mockResolvedValue(response(job)); mocks.blocked.mockReturnValue(true)
    await execute(db, reg, run.id); expect(read().reason).toBe('budget'); expect(mocks.service).not.toHaveBeenCalled()
    mocks.blocked.mockReturnValue(false); mocks.compute.mockResolvedValue({ invalid: 1 })
    await execute(db, reg, run.id, 'retry'); expect(read().status).toBe('failed'); expect(mocks.notify).not.toHaveBeenCalled()

    // Local customCapability bypasses model budget
    mocks.service.mockReset(); mocks.compute.mockClear(); mocks.inspect.mockClear()
    setup({ service, capability: undefined, instruction: undefined, customCapability: 'index' })
    mocks.blocked.mockReturnValue(true); mocks.service.mockResolvedValue(response({ status: 'completed', result: { name: 'Ada' } }))
    await execute(db, reg, run.id); expect(read().status).toBe('completed'); expect(mocks.compute).not.toHaveBeenCalled(); expect(mocks.inspect).not.toHaveBeenCalled()

    // Route revalidation between MCP and inference + blocked recovery + unknown cancel + hot poll guard
    mocks.blocked.mockReturnValue(false); mocks.service.mockReset(); mocks.compute.mockClear(); mocks.inspect.mockResolvedValue({ available: true, revision: 'model' })
    setup({ service })
    mocks.service.mockImplementation(async () => { mocks.inspect.mockResolvedValue({ available: true, revision: 'elsewhere' }); return response(job) })
    await execute(db, reg, run.id); expect(read().reason).toBe('route_changed'); expect(mocks.compute).not.toHaveBeenCalled()

    mocks.service.mockReset(); mocks.inspect.mockResolvedValue({ available: true, revision: 'model' }); setup({ service })
    db.update(run, { status: 'waiting', next: 'query', jobId: 'job', routeRevision: 'model' })
    mocks.inspect.mockResolvedValueOnce({ available: false, revision: 'other', reason: 'disabled' })
    await execute(db, reg, run.id); expect(read().status).toBe('blocked')
    mocks.service.mockResolvedValue(response({ status: 'unchanged' }))
    await execute(db, reg, run.id, 'retry')
    expect(mocks.service.mock.calls.map(([r]) => r.tool)).toEqual(['query']); expect(read().status).toBe('unchanged'); expect(db.sources(reg.binding)[0].data).toBeNull()

    mocks.service.mockReset(); setup({ service }); db.update(run, { status: 'waiting', jobId: 'job', next: 'query' })
    mocks.service.mockResolvedValue(response({ status: 'running' }))
    interrupt(db, reg, run, 'cancelled')
    await vi.waitFor(() => expect(read().status).toBe('unknown'))
    expect(mocks.service.mock.calls[0][0].args).not.toHaveProperty('data')

    mocks.service.mockReset(); setup({ service }); db.update(run, { status: 'waiting', next: 'query', jobId: 'job', progress: 0.5 })
    mocks.service.mockResolvedValue(response({ status: 'running', jobId: 'job', progress: 0.5, pollAfterMs: 1 }))
    await execute(db, reg, run.id); await execute(new BackgroundStore(db.db), reg, run.id)
    expect(mocks.service).toHaveBeenCalledTimes(1); expect(read().reason).toBe('awaiting_progress')

    // Unreadable source / unrecognized run state preserved untouched
    setup(); mocks.compute.mockClear()
    const damaged = JSON.stringify({ ...run, status: 'future_action', next: 'submit' })
    db.db.prepare('UPDATE background_runs SET state=? WHERE id=?').run(damaged, run.id)
    db.db.prepare("UPDATE background_sources SET state='{' WHERE binding=?").run(reg.binding)
    expect(() => db.put(reg.binding, source)).toThrow('background_invalid_source')
    await execute(db, reg, run.id)
    expect(db.runs(reg.binding)).toHaveLength(0)
    expect(db.db.prepare('SELECT state FROM background_runs WHERE id=?').pluck().get(run.id)).toBe(damaged)
    expect(mocks.compute).not.toHaveBeenCalled()
  })
})

describe('background task installation lifecycle, leases, schedules, and personal bindings', () => {
  const source = { objectId: 'chapter', revision: 1, data: { text: 'original' } }

  beforeEach(async () => {
    mocks.mode = 'install'
    await fs.mkdir(parent, { recursive: true })
    mocks.root = await fs.mkdtemp(path.join(parent, 'background-install-'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(mocks.root, 'space'))
    mocks.inspect.mockReset().mockResolvedValue({ available: true, revision: 'test' })
    mocks.compute.mockReset().mockResolvedValue('done')
    startBackgroundTasks()
  })

  afterEach(async () => {
    await closeDatabase()
    vi.unstubAllEnvs()
    mocks.mode = 'real'
    if (path.dirname(mocks.root) === parent) await fs.rm(mocks.root, { recursive: true, force: true, maxRetries: 3 })
  })

  async function writePackage(name: string, version = '1', capability = 'text.generate') {
    const pkgRoot = path.join(mocks.root, name)
    const requirements = [{ capability: 'backgroundTasksV1', access: 'read-write' }, { capability: 'fileLeasesV1', access: 'read' }]
    const apps = ['notes', 'other'].map((id) => ({ id, title: id, entry: 'ui/page.html', requirements }))
    const backgroundTasks = version ? [{ id: 'extract', version, appId: 'notes', title: 'Extract', description: 'Test', triggers: ['event', 'manual'], capability, instruction: 'Extract', inputSchema: { type: 'object' }, mediaTypes: ['image/png'] }] : []
    await fs.mkdir(path.join(pkgRoot, 'ui'), { recursive: true })
    await fs.writeFile(path.join(pkgRoot, 'ui/page.html'), '<main>Notes</main>')
    await fs.writeFile(path.join(pkgRoot, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name, version: '1.0.0', extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { apps, backgroundTasks } } } }))
    return pkgRoot
  }

  async function page(id: string, app = 'notes') {
    const manager = getExtensionManager(), { url } = await manager.readAppDocument(id, app)
    return {
      url,
      request: (type: string, fields = {}) => manager.advancedRequest(id, app, url, { type: 'background:' + type, taskId: 'extract', ...fields }),
      grantFile: async (file: string) => (await manager.grantDroppedFileLeases(id, app, url, [file], () => {}))[0],
      close: () => manager.closeAppDocument(id, app, url),
    }
  }

  async function task(id: string) {
    const match = (await manageBackgroundTasks({ action: 'list' })).find((entry) => entry.installationId === id)
    if (!match) throw new Error('Missing task registration')
    return match
  }

  const manage = (entry: BackgroundTaskInfo, action: string) => manageBackgroundTasks({
    action, taskId: entry.id, installationId: entry.installationId, version: entry.version,
    binding: entry.binding, expectedRevision: entry.revision, ...(action === 'grant' && { triggers: entry.triggers }),
  })

  it('isolates task names, invalidates grants on lifecycle changes, and binds personal commands to exact authorized objects', async () => {
    const manager = getExtensionManager()
    const first = await manager.installDirectory(await writePackage('notes-first'))
    const second = await manager.installDirectory(await writePackage('notes-second'))
    const a = await page(first.id), b = await page(second.id), other = await page(first.id, 'other')
    const original = await task(first.id)
    await manage(original, 'grant'); await a.request('put', { source })
    await expect(b.request('event', { source, installationId: first.id })).rejects.toThrow('background_not_authorized')
    await expect(other.request('event', { source })).rejects.toThrow('background_not_authorized')
    await expect(manager.advancedRequest(first.id, 'notes', b.url, { type: 'background:list' })).rejects.toThrow()
    await expect(manage({ ...original, installationId: second.id }, 'grant')).rejects.toThrow('background_registration_changed')
    await manage(await task(second.id), 'grant')
    await manager.updateDirectory(first.id, await writePackage('notes-first', ''))
    await expect(a.request('list')).rejects.toThrow()
    expect(await manageBackgroundTasks({ action: 'list' })).toMatchObject([{ installationId: second.id }, { installationId: first.id, archived: true, authorized: false, suspension: 'removed' }])
    for (const version of ['1', '2']) {
      await manager.updateDirectory(first.id, await writePackage('notes-first', version))
      const changed = await task(first.id)
      expect(changed).toMatchObject({ version, authorized: false, sourceCount: 0, runs: [] })
      expect(changed.binding).not.toBe(original.binding)
      await expect(manage(original, 'grant')).rejects.toThrow('background_registration_changed')
      await manage(changed, 'grant')
    }
    await manager.setEnabled(first.id, false); await manager.setEnabled(first.id, true)
    expect((await task(first.id)).authorized).toBe(false)
    await manage(await task(first.id), 'restore'); await manager.uninstall(first.id)
    const restored = await manager.installDirectory(await writePackage('notes-first', '2'))
    expect(restored.id).toBe(first.id)
    expect(await task(restored.id)).toMatchObject({ authorized: false, sourceCount: 0, runs: [] })
    expect(await task(second.id)).toMatchObject({ authorized: true, sourceCount: 0, runs: [] })

    // Personal command bound to exact object requires re-preview on source change
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', path.join(mocks.root, 'assets'))
    const owned = await manager.installDirectory(await writePackage('owned'))
    const doc = await page(owned.id)
    const asset = parsePersonalCommand({ kind: 'personal-command', schemaVersion: 1, id: 'chapter', name: '摘要', version: '1', source: 'local', scope: 'global', enabled: true, action: { kind: 'background', packageId: 'owned', taskId: 'extract' }, input: 'none', output: 'owner', placements: ['slash'], parameters: [], aliases: [], triggers: ['manual', 'event'] })
    await editPersonalCommand({ workspacePath: null, id: asset.id, asset, expectedRevision: null })
    const call = (action: string, extra: Record<string, unknown> = {}) => managePersonalAutomation({ asset, workspacePath: null, action, ...extra })
    const policy = { objectId: source.objectId, event: 'PostCompact' }
    expect((await call('inspect', { policy })).canBind).toBe(false)
    await manage(await task(owned.id), 'grant'); await doc.request('put', { source })
    const pre = await call('inspect', { policy }); expect(pre.canBind).toBe(true)
    const binding = await call('bind', { policy, revision: pre.revision })
    const runReq = { revision: binding.revision, requestId: 'start' }
    await doc.request('put', { source: { ...source, revision: 2, data: { text: 'changed' } } })
    await expect(call('run', runReq)).rejects.toThrow('重新预览')
    expect(mocks.compute).not.toHaveBeenCalled()
    const freshReq = { ...runReq, revision: (await call('inspect')).revision }
    const submitted = (await call('run', freshReq)).result
    expect(submitted).toMatchObject({ status: 'submitted', value: { runIds: [expect.any(String)] } })
    expect((await call('run', freshReq)).result).toEqual(submitted)
    await vi.waitFor(async () => expect((await task(owned.id)).runs[0]).toMatchObject({ status: 'ready', sourceRevision: 2 }))
    expect(mocks.compute).toHaveBeenCalledOnce()
    await manage(await task(owned.id), 'revoke'); await manage(await task(owned.id), 'grant'); await doc.request('put', { source })
    expect((await call('inspect')).bound).toBe(false)
  })

  it('preserves verified owners/receipts across icon updates & DB reopens, rejects unowned plans, and isolates incompatible updates', async () => {
    const manager = getExtensionManager(), pkgRoot = await writePackage('upgrade')
    const file = path.join(pkgRoot, 'plugin.json'), json = JSON.parse(await fs.readFile(file, 'utf8'))
    json.extensions['com.hongbaoshu'].contributes.backgroundTasks[0].triggers.push('schedule')
    await fs.writeFile(file, JSON.stringify(json))
    const { id } = await manager.installDirectory(pkgRoot), doc = await page(id)
    let now = Date.now()
    const start = () => installScheduledTaskService({ database: getDb, now: () => now, onError: vi.fn(), deliver: (t, key, meta) => { deliverBackgroundTask(t, key, meta.deliveredAt) } }, startBackgroundTasks)
    let clock = start()
    try {
      const original = await task(id)
      await manageBackgroundTasks({ action: 'grant', taskId: original.id, installationId: id, version: original.version, binding: original.binding, expectedRevision: 0, triggers: ['manual', 'schedule'], localOnly: true, at: new Date(now + 60000).toISOString() })
      await doc.request('put', { source })
      const taskBefore = clock.list()[0]
      getDb().prepare('INSERT INTO background_plans VALUES(?,?,?)').run('damaged', id, '{')
      for (let round = 0; round < 2; round++) {
        clock.shutdown(); await closeDatabase(); clock = start()
        if (!round) {
          const old = await task(id)
          await fs.mkdir(path.join(pkgRoot, 'assets')); await fs.writeFile(path.join(pkgRoot, 'assets/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
          await manager.updateDirectory(id, pkgRoot)
          await expect(manage(old, 'run')).rejects.toThrow('background_revision_changed')
          expect(await task(id)).toMatchObject({ authorized: true, localOnly: true, binding: original.binding, sourceCount: 1 })
          expect(clock.list()).toEqual([taskBefore])
        }
        now += 60000; clock.tick()
        await vi.waitFor(async () => expect((await task(id)).runs[0]).toMatchObject({ status: 'ready', result: 'done' }))
        expect(clock.list()).toMatchObject([{ status: 'delivered', id: taskBefore.id, revision: 2 }])
        expect(getDb().prepare("SELECT state FROM background_plans WHERE binding='damaged'").pluck().get()).toBe('{')
        expect(mocks.compute).toHaveBeenCalledTimes(1)
      }
      const old = await task(id); await manage(old, 'pause')
      await fs.writeFile(path.join(pkgRoot, 'assets/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><path/></svg>')
      await manager.updateDirectory(id, pkgRoot)
      expect(await task(id)).toMatchObject({ paused: true, authorized: true, runs: old.runs })
      await manage(await task(id), 'resume')
      await (await page(id)).request('ack', { deliveryId: old.runs[0].deliveryId })
      expect((await task(id)).runs[0].status).toBe('completed')
      await manager.uninstall(id, { keepData: true, assertCurrent() {} }); await manager.clearData(id)
      expect(clock.list()).toHaveLength(0)
      for (const table of ['background_plans', 'background_sources', 'background_runs', 'background_media']) {
        expect(getDb().prepare('SELECT count(*) FROM ' + table).pluck().get()).toBe(0)
      }
    } finally { clock.shutdown() }

    // Incompatible authority update archives runs and rejects stale receipts
    mocks.compute.mockReset().mockResolvedValue('done')
    const permRoot = await writePackage('permissions'), perm = await manager.installDirectory(permRoot), permDoc = await page(perm.id)
    await manage(await task(perm.id), 'grant'); await permDoc.request('event', { source })
    await vi.waitFor(async () => expect((await task(perm.id)).runs[0].status).toBe('ready'))
    const receipt = (await task(perm.id)).runs[0].deliveryId
    let finish!: (value: string) => void
    mocks.compute.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await permDoc.request('event', { source: { ...source, objectId: 'next' } })
    await vi.waitFor(() => expect(mocks.compute).toHaveBeenCalledTimes(2))
    const pManifest = path.join(permRoot, 'plugin.json'), pJson = JSON.parse(await fs.readFile(pManifest, 'utf8'))
    pJson.extensions['com.hongbaoshu'].contributes.apps[0].requirements.push({ capability: 'pluginServiceV1', access: 'read-write' })
    await fs.writeFile(pManifest, JSON.stringify(pJson))
    await manager.updateDirectory(perm.id, permRoot)
    expect(mocks.compute.mock.calls[1][0].signal.aborted).toBe(true)
    finish('stale')
    const live = await task(perm.id); expect(live).toMatchObject({ authorized: false, runs: [] })
    const archive = (await manageBackgroundTasks({ action: 'list' })).find((t) => t.archived && t.installationId === perm.id)!
    expect(archive).toMatchObject({ suspension: 'changed', runs: [{ objectId: 'next' }, { status: 'ready', deliveryId: receipt, result: 'done' }] })
    expect(JSON.stringify(archive)).not.toContain('stale')
    await manage(live, 'grant')
    await expect((await page(perm.id)).request('ack', { deliveryId: receipt })).rejects.toThrow('invalid_background_receipt')
    await manage(archive, 'erase')
  })

  it('blocks unowned predecessor adoption, handles pause/resume/interruption durability, and isolates document media leases', async () => {
    const manager = getExtensionManager()
    // Unowned predecessor not adopted
    const predRoot = await writePackage('predecessor'), pred = await manager.installDirectory(predRoot), predOrig = await task(pred.id)
    await manage(predOrig, 'grant'); await (await page(pred.id)).request('put', { source })
    getDb().prepare("UPDATE background_plans SET state=json_remove(state,'$.owner') WHERE binding=?").run(predOrig.binding)
    await closeDatabase()
    const registryFile = path.join(mocks.root, 'extensions', 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    delete registry.installations[0].executionDigest; delete registry.installations[0].lineage
    await fs.writeFile(registryFile, JSON.stringify(registry))
    await fs.mkdir(path.join(predRoot, 'assets')); await fs.writeFile(path.join(predRoot, 'assets/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    await manager.updateDirectory(pred.id, predRoot)
    startBackgroundTasks()
    expect(await task(pred.id)).toMatchObject({ authorized: false, sourceCount: 0 })
    expect(await manageBackgroundTasks({ action: 'list' })).toContainEqual(expect.objectContaining({ binding: predOrig.binding, authorized: false, archived: true, suspension: 'unverified', sourceCount: 1 }))
    await expect(manage(await task(pred.id), 'run')).rejects.toThrow('background_not_authorized')

    // Interrupted inference on compatible update stays unknown
    const intRoot = await writePackage('interrupted'), interrupted = await manager.installDirectory(intRoot)
    await manage(await task(interrupted.id), 'grant')
    let resolveInt!: (value: string) => void
    mocks.compute.mockImplementationOnce(() => new Promise((done) => { resolveInt = done }))
    await (await page(interrupted.id)).request('event', { source })
    await vi.waitFor(() => expect(mocks.compute).toHaveBeenCalledOnce())
    await manager.updateDirectory(interrupted.id, intRoot)
    resolveInt('late')
    await vi.waitFor(async () => expect((await task(interrupted.id)).runs[0]).toMatchObject({ status: 'unknown', reason: 'completion_unknown' }))
    expect((await task(interrupted.id)).runs[0].result).toBeUndefined()

    // Queued pause/resume + stale cancel + paused execution across DB reopen
    mocks.compute.mockReset().mockResolvedValue('done')
    const q = await manager.installDirectory(await writePackage('queued')), qDoc = await page(q.id)
    await manage(await task(q.id), 'grant')
    let releaseInspect!: () => void
    mocks.inspect.mockImplementationOnce(async () => { await new Promise<void>((r) => { releaseInspect = r }); return { available: true, revision: 'test' } })
    await qDoc.request('event', { source })
    await vi.waitFor(() => expect(releaseInspect).toBeTypeOf('function'))
    expect(readAppShutdownActivity().ids.length).toBeGreaterThan(0)
    const queued = await task(q.id); expect(queued.runs[0].status).toBe('queued')
    await manage(queued, 'pause'); releaseInspect()
    await closeDatabase(); startBackgroundTasks()
    expect((await task(q.id)).paused).toBe(true); expect(mocks.compute).not.toHaveBeenCalled()
    await manage(await task(q.id), 'resume')
    await vi.waitFor(async () => expect((await task(q.id)).runs[0].status).toBe('ready'))
    const qReceipt = (await task(q.id)).runs[0].deliveryId
    await qDoc.request('ack', { deliveryId: qReceipt })
    const oldRun = (await task(q.id)).runs[0]
    await qDoc.request('ack', { deliveryId: qReceipt })
    expect((await task(q.id)).runs[0].revision).toBe(oldRun.revision)
    await qDoc.request('put', { source: { ...source, revision: 2, data: { text: 'new' } } })
    await expect(qDoc.request('cancel', { runId: oldRun.id, expectedRevision: oldRun.revision })).rejects.toThrow('background_revision_changed')
    await qDoc.request('run', { objectId: source.objectId })
    await vi.waitFor(async () => expect((await task(q.id)).runs[0]).toMatchObject({ sourceRevision: 2, status: 'ready' }))
    expect(mocks.compute.mock.calls[1][0].data).toEqual({ text: 'new' })

    let finishPaused!: (value: string) => void
    mocks.compute.mockReset().mockImplementationOnce(() => new Promise((r) => { finishPaused = r })).mockResolvedValue('done')
    const p = await manager.installDirectory(await writePackage('notes')), pDoc = await page(p.id)
    await manage(await task(p.id), 'grant'); await pDoc.request('event', { source })
    await vi.waitFor(() => expect(mocks.compute).toHaveBeenCalledOnce())
    await manage(await task(p.id), 'pause'); expect(mocks.compute.mock.calls[0][0].signal.aborted).toBe(true); finishPaused('stale')
    await expect(pDoc.request('event', { source })).rejects.toThrow('background_paused')
    await closeDatabase(); startBackgroundTasks()
    expect(await task(p.id)).toMatchObject({ paused: true, runs: [{ status: 'computing' }] })
    await manage(await task(p.id), 'resume')
    await vi.waitFor(async () => expect((await task(p.id)).runs[0]).toMatchObject({ status: 'ready', result: 'done' }))
    const pReceipt = (await task(p.id)).runs[0].deliveryId
    await manage(await task(p.id), 'pause'); await expect(pDoc.request('ack', { deliveryId: pReceipt })).rejects.toThrow('background_paused')
    await manage(await task(p.id), 'revoke'); await closeDatabase(); startBackgroundTasks()
    await expect(pDoc.request('ack', { deliveryId: pReceipt })).rejects.toThrow('background_not_authorized')

    // Document lease capture & media reissuing isolation
    mocks.compute.mockReset()
    const editor = await manager.installDirectory(await writePackage('editor', '1', 'image.edit'))
    const other = await manager.installDirectory(await writePackage('other', '1', 'image.edit'))
    await manage(await task(editor.id), 'grant'); await manage(await task(other.id), 'grant')
    const first = await page(editor.id), foreign = await page(other.id)
    const file = path.join(mocks.root, 'picture.png')
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/jV8AAAAASUVORK5CYII=', 'base64')
    await fs.writeFile(file, bytes)
    const stale = await first.grantFile(file)
    const submit = (doc: typeof first, leaseId: string) => doc.request('put', { source: { ...source, leaseIds: [leaseId] } })
    await fs.writeFile(file, 'replaced'); await expect(submit(first, stale.leaseId)).rejects.toThrow(/changed/u)
    await fs.writeFile(file, bytes)
    const lease = await first.grantFile(file); await foreign.grantFile(file)
    await expect(submit(foreign, lease.leaseId)).rejects.toThrow(/lease/u)
    await submit(first, lease.leaseId); first.close(); await fs.writeFile(file, 'replacement after capture')
    const readRes = (url: string) => manager.readResource(new Request(url))
    expect((await readRes(lease.streamUrl)).ok).toBe(false)
    mocks.compute.mockResolvedValueOnce({ files: [{ mimeType: 'image/png', bytes }] })
    await manage(await task(editor.id), 'run')
    await vi.waitFor(async () => expect((await task(editor.id)).runs[0]?.status).toBe('ready'))
    expect(mocks.compute.mock.calls[0][0].media).toEqual([{ mimeType: 'image/png', name: 'picture.png', bytes }])
    const getFile = async (doc: typeof first) => ((await doc.request('list')) as { items: { runs: { result: { files: { url: string }[] } }[] }[] }).items[0].runs[0].result.files[0].url
    const second = await page(editor.id), url = await getFile(second)
    expect(Buffer.from(await (await readRes(url)).arrayBuffer())).toEqual(bytes)
    for (const d of [foreign, await page(editor.id, 'other')]) expect((await readRes(new URL(new URL(url).pathname, d.url).href)).ok).toBe(false)
    second.close(); expect((await readRes(url)).ok).toBe(false)
    const third = await page(editor.id), fresh = await getFile(third)
    expect(fresh).not.toBe(url); expect((await readRes(fresh)).ok).toBe(true)
    await manage(await task(editor.id), 'revoke'); expect((await readRes(fresh)).ok).toBe(false)
    expect(getDb().prepare('SELECT COUNT(*) FROM background_media').pluck().get()).toBe(0)
  })
})
