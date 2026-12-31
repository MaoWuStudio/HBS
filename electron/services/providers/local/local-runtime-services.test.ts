// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalRuntimeRequest, LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import { createElectronMock } from '../../../test-support/electron-mock'
import { desktopOllama } from './desktop-ollama'
import { controlGenerationService, disposeGenerationServices, ensureGenerationService, generationBusy } from './generation-service'
import { checkRuntimeChange, controlLocalRuntime, startConfiguredRuntimes } from './runtime-control'
import { applyLocalRuntimeUpdate, readLocalRequest, storedLocalRuntime } from './runtime-options'

const folder = path.resolve('.tmp/test-artifacts')
mkdirSync(folder, { recursive: true })
const ollamaDirectory = realpathSync(mkdtempSync(path.join(folder, 'ollama-desktop-')))
const ollamaExecutable = path.join(ollamaDirectory, process.platform === 'win32' ? 'ollama.exe' : 'ollama')
// Never run the fixture or search a developer's installation during this suite.
writeFileSync(ollamaExecutable, '', { mode: 0o700 })
const generationExecutable = path.join(realpathSync(mkdtempSync(path.join(folder, 'generation-desktop-'))), 'fixture.exe')
writeFileSync(generationExecutable, '', { mode: 0o700 })

const generationState = vi.hoisted(() => ({ providers: {} as Record<string, ApiProviderConfig>, running: false }))

vi.mock('./ollama-management', () => ({ verifyLocalModel: vi.fn() }))
vi.mock('../../config/config-store', () => ({ loadConfig: () => generationState, saveConfigOrThrow: vi.fn() }))
vi.mock('../catalog/provider-model-catalog', () => ({ currentProviderModelCatalogService: () => undefined }))
vi.mock('../catalog/provider-model-catalog-sources', () => ({ buildProviderModelSources: () => [] }))
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), createConnection: vi.fn() }))
vi.mock('electron', () => createElectronMock({
  net: { fetch: undefined },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [generationExecutable] }) },
}).electronMock)

const root = 'http://127.0.0.1:11434'
const connect: LocalRuntimeSettings = { engine: 'ollama', startup: 'connect' }
const managed: LocalRuntimeSettings = {
  ...connect,
  startup: 'manual',
  executable: ollamaExecutable,
  modelDirectory: path.join(ollamaDirectory, 'my models'),
}
const target = { provider: 'local-11434', baseUrl: root + '/v1' }
const execute = (request: LocalRuntimeRequest, settings = connect) => desktopOllama.execute(root, settings, request)
const read = () => execute({ ...target, action: 'read' })
const refresh = () => execute({ ...target, action: 'refresh' })
const model = 'example:latest'
const tag = { name: model, size: 500, digest: 'A', details: { quantization_level: 'Q4_K_M' } }
const remote = { name: 'custom:7b', remote_host: 'https://cloud.invalid', remote_model: 'custom' }
const version = { version: 'test' }
const memory = { name: 'example', size: 600, size_vram: 400, context_length: 8192, expires_at: '2026-12-16T12:00:00Z' }

function setupOllama() {
  const server = {
    running: true, loaded: false,
    tags: [tag, remote] as unknown[],
    ps: () => Response.json({ models: server.loaded ? [memory] : [] }),
    pull: () => new Response('{"status":"success"}'),
  }
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.origin !== root || !server.running) throw new TypeError('network offline')
    if (url.pathname === '/api/version') return Response.json(version)
    if (url.pathname === '/api/tags') return Response.json({ models: server.tags })
    if (url.pathname === '/api/ps') return server.ps()
    if (url.pathname === '/api/generate') {
      server.loaded = JSON.parse(String(init?.body)).keep_alive !== 0
      return Response.json({ done: true })
    }
    if (url.pathname === '/api/pull') return server.pull()
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', send)
  const child = Object.assign(new EventEmitter(), {
    pid: 11,
    kill: vi.fn(() => {
      server.running = false
      child.emit('exit', 0)
      return true
    }),
  })
  vi.mocked(spawn).mockImplementation(() => {
    server.running = true
    return child as unknown as ChildProcess
  })
  const calls = (method: string) => send.mock.calls.filter(([url]) => url === root + '/api/' + method)
  const inputs = (method: string) => calls(method).map(([, init]) => JSON.parse(String(init?.body)) as unknown)
  return { server, send, child, calls, inputs }
}

describe('desktop Ollama runtime', () => {
  beforeEach(() => vi.mocked(spawn).mockReset())
  afterEach(() => {
    desktopOllama.dispose()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  describe('service ownership', () => {
    it('never acquires a running external service or stops it, and does not start one on passive detection', async () => {
      const { server, child, send } = setupOllama()
      await desktopOllama.startup(root, { ...managed, startup: 'app' })
      expect(await execute({ ...target, action: 'start' }, managed)).toMatchObject({ status: 'online', owned: false })
      await expect(execute({ ...target, action: 'stop' }, managed)).rejects.toThrow('ollama_server_not_owned')
      server.running = false
      send.mockClear()
      expect(await execute({ baseUrl: root, action: 'detect' }, managed)).toMatchObject({ status: 'stopped' })
      expect(await refresh()).toMatchObject({ status: 'offline' })
      await desktopOllama.ensureReady(root, managed)
      await desktopOllama.startup(root, { ...managed, startup: 'on-demand' })
      expect(spawn).not.toHaveBeenCalled()
      expect(child.kill).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(2)
    })

    it('shares one on-demand child, isolates cancelled waiters, and stops only by child handle', async () => {
      const { server, child } = setupOllama()
      server.running = false
      vi.stubEnv('HBS_API_KEY', 'fixture')
      const settings = { ...managed, startup: 'on-demand' as const }
      const controller = new AbortController()
      const first = desktopOllama.ensureReady(root, settings, controller.signal)
      const second = desktopOllama.ensureReady(target.baseUrl, settings)
      expect(desktopOllama.busy(root)).toBe(true)
      controller.abort(new Error('cancelled'))
      await expect(first).rejects.toThrow('cancelled')
      await second
      expect(spawn).toHaveBeenCalledExactlyOnceWith(ollamaExecutable, ['serve'], expect.objectContaining({
        shell: false, windowsHide: true, cwd: ollamaDirectory,
        env: expect.objectContaining({ OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_MODELS: managed.modelDirectory }),
      }))
      expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env).not.toHaveProperty('HBS_API_KEY')
      expect(desktopOllama.owns(root)).toBe(true)
      expect(desktopOllama.owns('http://127.0.0.1:19191')).toBe(false)
      expect(await execute({ ...target, action: 'stop' }, managed)).toMatchObject({ owned: false, status: 'stopped' })
      expect(child.kill).toHaveBeenCalledTimes(1)
    })

    it('relinquishes ownership on unexpected exit, including failed launches', async () => {
      const { server, child } = setupOllama()
      server.running = false
      await desktopOllama.startup(root, { ...managed, startup: 'app' })
      child.emit('exit', 1)
      expect(desktopOllama.owns(root)).toBe(false)
      expect(await read()).toMatchObject({ status: 'stopped', owned: false })
      server.running = false
      vi.mocked(spawn).mockImplementationOnce(() => {
        const failed = new EventEmitter()
        queueMicrotask(() => failed.emit('error', new Error('failed')))
        return failed as ChildProcess
      })
      await expect(execute({ ...target, action: 'start' }, managed)).rejects.toThrow('ollama_start_failed')
      expect(desktopOllama.owns(root)).toBe(false)
      expect(child.kill).not.toHaveBeenCalled()
    })

    it('validates local endpoints, executable and process settings before dispatch', async () => {
      const { send, server } = setupOllama()
      server.running = false
      for (const url of ['https://provider.invalid', root + '/other', root + '?redirect=1']) {
        await expect(desktopOllama.startup(url, { ...managed, startup: 'app' })).rejects.toThrow()
      }
      expect(send).not.toHaveBeenCalled()
      await expect(execute({ ...target, action: 'start' })).rejects.toThrow('ollama_server_not_owned')
      for (const file of ['ollama', './ollama', path.join(ollamaDirectory, 'other.exe')]) {
        await expect(execute({ ...target, action: 'start' }, { ...managed, executable: file })).rejects.toThrow('ollama_executable_invalid')
      }
      vi.mocked(send).mockResolvedValueOnce(new Response('denied', { status: 403 }))
      await expect(execute({ ...target, action: 'start' }, managed)).rejects.toThrow('ollama_http_403')
      expect(spawn).not.toHaveBeenCalled()
    })

    it('disposes its own process and never starts a new one after shutdown during a probe', async () => {
      const { server, child } = setupOllama()
      server.running = false
      await execute({ ...target, action: 'start' }, managed)
      const pending = desktopOllama.startup('http://localhost:18181', { ...managed, startup: 'app' })
      desktopOllama.dispose()
      await expect(pending).rejects.toThrow()
      expect(child.kill).toHaveBeenCalledTimes(1)
      expect(spawn).toHaveBeenCalledTimes(1)
    })
  })

  describe('inventory and residency', () => {
    it('distinguishes an empty online catalog, downloaded files, loaded resources, partial readings and disconnects', async () => {
      const { server, send } = setupOllama()
      server.tags = []
      expect(await refresh()).toMatchObject({ status: 'online', models: [], ...version })
      server.tags = [tag, null, 0, remote, { name: 'example:cloud' }]
      expect((await refresh()).models).toMatchObject([
        { name: model, loaded: false, quantization: 'Q4_K_M' }, { name: remote.name, cloud: true }, { cloud: true },
      ])
      server.loaded = true
      expect((await refresh()).models[0]).toMatchObject({
        name: model, size: 500, loaded: true, sizeVram: 400, contextLength: 8192, expiresAt: memory.expires_at,
      })
      server.ps = () => Response.json({ error: 'secret' })
      const partial = await refresh()
      expect(partial).toMatchObject({ status: 'online', error: 'ollama_response_invalid' })
      expect(partial.models[0]).not.toHaveProperty('loaded')
      server.running = false
      expect(await refresh()).toMatchObject({ status: 'offline', models: [{ name: model }, { name: remote.name }, { name: 'example:cloud' }] })
      send.mockClear()
      await read()
      expect(send).not.toHaveBeenCalled()
    })

    it('detects cloud aliases and rejects remote preloads, releases and unknown inference targets', async () => {
      const { send, calls } = setupOllama()
      await expect(desktopOllama.isCloudModel(root, 'other:70b-cloud')).resolves.toBe(true)
      expect(send).not.toHaveBeenCalled()
      expect(await desktopOllama.isCloudModel(root, remote.name)).toBe(true)
      expect(await desktopOllama.isCloudModel(root, 'example')).toBe(false)
      await expect(desktopOllama.isCloudModel(root, 'unknown')).rejects.toThrow('ollama_model_missing')
      for (const action of ['load', 'release'] as const) {
        await expect(execute({ ...target, action, model: remote.name })).rejects.toThrow('ollama_cloud_model')
      }
      expect(calls('generate')).toHaveLength(0)
    })

    it('preloads once only on connection, sends configured native options, and respects explicit release', async () => {
      const { inputs } = setupOllama()
      const settings = { ...connect, models: { example: { preload: true, numCtx: 8192, keepAlive: 900 }, [remote.name]: { preload: true } } }
      await execute({ action: 'detect', baseUrl: root }, settings)
      expect(inputs('generate')).toEqual([])
      expect((await execute({ ...target, action: 'refresh' }, settings)).models[0]?.loaded).toBe(true)
      expect((await execute({ ...target, action: 'release', model }, settings)).models[0]?.loaded).toBe(false)
      await execute({ ...target, action: 'refresh' }, settings)
      expect(inputs('generate')).toEqual([
        { model, stream: false, keep_alive: 900, options: { num_ctx: 8192 } },
        { model, stream: false, keep_alive: 0 },
      ])
      await execute({ ...target, action: 'load', model })
      expect(inputs('generate').at(-1)).toEqual({ model, stream: false })
    })

    it('shares a preload across windows and does not poll for unavailable preloads on every model request', async () => {
      const { inputs, calls } = setupOllama()
      const settings = { ...connect, models: {
        [model]: { preload: true, keepAlive: -1 }, missing: { preload: true }, [remote.name]: { preload: true },
      } }
      const connectLocal = () => execute({ ...target, action: 'refresh' }, settings)
      const [first, second] = await Promise.all([connectLocal(), connectLocal(), desktopOllama.ensureReady(root, settings)])
      expect(first.models[0]?.loaded).toBe(true)
      expect(second.models[0]?.loaded).toBe(true)
      expect(inputs('generate')).toEqual([{ model, stream: false, keep_alive: -1 }])
      const probes = calls('tags').length
      await desktopOllama.ensureReady(root, settings)
      expect(calls('tags')).toHaveLength(probes)
    })
  })

  describe('download jobs', () => {
    it('tracks split NDJSON and repeated digests across reads, reconciles actual names and notifies once', async () => {
      const { server, calls, inputs } = setupOllama()
      const done = vi.fn()
      let controller: ReadableStreamDefaultController<Uint8Array>
      server.pull = () => new Response(new ReadableStream({ start(stream) { controller = stream } }))
      const request = { ...target, action: 'pull', model: 'example' } as const
      expect((await desktopOllama.execute(root, connect, request, done)).downloads).toEqual([{ model: 'example', status: 'downloading' }])
      await execute({ ...request, model })
      expect(calls('pull')).toHaveLength(1)
      expect(inputs('pull')).toEqual([{ model: 'example', stream: true }])
      const write = (line: string) => controller.enqueue(new TextEncoder().encode(line))
      write('{"status":"pulling","digest":"a","total":100,"completed":4}\r\n{"status":')
      write('"pulling","digest":"a","total":100,"completed":7}\n{"status":"pulling","digest":"b","total":10}\n')
      await vi.waitFor(async () => expect((await read()).downloads?.[0]).toMatchObject({ completed: 7, total: 110 }))
      expect(desktopOllama.busy(root)).toBe(true)
      write('{"status":"success"}')
      controller!.close()
      await vi.waitFor(async () => expect((await read()).downloads?.[0]?.status).toBe('completed'))
      expect(done).toHaveBeenCalledExactlyOnceWith(model)
      expect(desktopOllama.busy(root)).toBe(false)
      expect((await read()).models[0]?.name).toBe(model)
      for (const [, init] of calls('pull')) expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' })
    })

    it('cancels the active reader and lets a subsequent pull complete without an old job overwriting it', async () => {
      const { server, calls } = setupOllama()
      const cancelled = vi.fn(), done = vi.fn()
      server.pull = () => new Response(new ReadableStream({ cancel: cancelled }))
      const request = { ...target, action: 'pull', model } as const
      await desktopOllama.execute(root, connect, request, done)
      await execute({ ...target, action: 'cancel', model })
      expect(calls('pull')[0]?.[1]?.signal?.aborted).toBe(true)
      expect(cancelled).toHaveBeenCalledTimes(1)
      expect((await read()).downloads?.[0]?.status).toBe('cancelled')
      server.pull = () => new Response('{"status":"success"}')
      await execute(request)
      await vi.waitFor(async () => expect((await read()).downloads?.[0]?.status).toBe('completed'))
      expect(done).not.toHaveBeenCalled()
    })

    it.each(['{"status":"pulling"}', '{"error":"sensitive"}', 'malformed'])('rejects incomplete or invalid pulls (%s)', async body => {
      const { server } = setupOllama()
      server.pull = () => new Response(body)
      await execute({ ...target, action: 'pull', model })
      await vi.waitFor(async () => {
        expect((await read()).downloads?.[0]).toMatchObject({ status: 'failed', error: 'ollama_pull_failed' })
      })
    })

    it('reports a failed list update separately from successful transfer', async () => {
      setupOllama()
      await desktopOllama.execute(root, connect, { ...target, action: 'pull', model }, () => { throw new Error('sensitive') })
      await vi.waitFor(async () => {
        expect((await read()).downloads?.[0]).toMatchObject({ status: 'completed', error: 'ollama_model_not_added' })
      })
    })

    it('does not publish a guessed alias if the daemon cannot confirm the downloaded tag', async () => {
      setupOllama()
      const added = vi.fn()
      await desktopOllama.execute(root, connect, { ...target, action: 'pull', model: 'new-tag' }, added)
      await vi.waitFor(async () => {
        expect((await read()).downloads?.[0]).toMatchObject({ status: 'completed', error: 'ollama_model_not_added' })
      })
      expect(added).not.toHaveBeenCalled()
    })
  })
})

describe('local generation service lifecycle', () => {
  const provider = 'local-draw'
  const baseUrl = 'http://127.0.0.1:9090/v1'
  const generationSettings: LocalRuntimeSettings = {
    engine: 'generation',
    startup: 'on-demand',
    executable: generationExecutable,
    generationProtocol: 'openai',
    generationModels: { picture: { kind: 'image-edit', enabled: true, seed: 0 } },
  }
  const call = (action: 'refresh' | 'read' | 'stop' | 'start') => controlGenerationService(provider, baseUrl, action)
  const channel = () => generationState.providers[provider]!
  const kill = vi.fn()

  beforeEach(() => {
    generationState.providers = { [provider]: { baseUrl, localRuntime: structuredClone(generationSettings) } }
    generationState.running = false
    vi.mocked(createConnection).mockImplementation(() => {
      const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
      queueMicrotask(() => {
        if (generationState.running) socket.emit('connect')
        else socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))
      })
      return socket as unknown as Socket
    })
    vi.mocked(spawn).mockImplementation(() => {
      generationState.running = true
      const child = Object.assign(new EventEmitter(), { pid: 78, kill })
      kill.mockImplementation(() => {
        generationState.running = false
        child.emit('exit', 0)
        return true
      })
      return child as unknown as ChildProcess
    })
  })

  afterEach(() => {
    disposeGenerationServices()
    vi.clearAllMocks()
  })

  it('starts a shared on-demand application exactly once and stops only the owned process', async () => {
    expect(await call('refresh')).toMatchObject({ status: 'stopped', owned: false })
    expect(spawn).not.toHaveBeenCalled()
    const signal = new AbortController().signal
    const starting = vi.fn()
    await Promise.all([ensureGenerationService(provider, signal, baseUrl, starting), ensureGenerationService(provider, signal, baseUrl)])
    expect(starting).toHaveBeenCalledOnce()
    await ensureGenerationService(provider, signal, baseUrl, starting)
    expect(starting).toHaveBeenCalledOnce()
    expect(spawn).toHaveBeenCalledExactlyOnceWith(generationExecutable, [], expect.objectContaining({ shell: false, windowsHide: true }))
    expect(await call('read')).toMatchObject({ status: 'online', owned: true })
    expect(() => checkRuntimeChange({ provider, baseUrl: baseUrl + '/other' }, channel())).toThrow('local_generation_busy')
    expect(await call('stop')).toMatchObject({ status: 'stopped', owned: false })
    await expect(call('stop')).rejects.toThrow('local_generation_not_owned')
    expect(kill).toHaveBeenCalledOnce()
  })

  it('never adopts external services or launches a manual or connection-only provider on a tool call', async () => {
    for (const startup of ['manual', 'connect'] as const) {
      channel().localRuntime!.startup = startup
      await ensureGenerationService(provider, new AbortController().signal, baseUrl)
    }
    await expect(call('start')).rejects.toThrow('local_generation_not_owned')
    channel().localRuntime!.startup = 'app'
    generationState.running = true
    startConfiguredRuntimes()
    expect(await call('start')).toMatchObject({ status: 'online', owned: false })
    expect(() => disposeGenerationServices()).not.toThrow()
    expect(spawn).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it('isolates disabled and moved services and disposes app-started children', async () => {
    channel().localRuntime!.startup = 'app'
    channel().modelPolicy = { disabled: true }
    startConfiguredRuntimes()
    await expect(call('start')).rejects.toThrow('local_endpoint_changed')
    channel().modelPolicy = {}
    const signal = new AbortController().signal
    await expect(ensureGenerationService(provider, signal, 'https://test.invalid')).rejects.toThrow('local_endpoint_invalid')
    await expect(ensureGenerationService(provider, signal, baseUrl + '/other')).rejects.toThrow('local_endpoint_changed')
    expect(spawn).not.toHaveBeenCalled()
    startConfiguredRuntimes()
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce())
    expect(generationBusy(provider)).toBe(true)
    disposeGenerationServices()
    expect(kill).toHaveBeenCalledOnce()
  })

  it('rejects stale hosts and honors cancellation before launching', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(ensureGenerationService(provider, controller.signal, baseUrl)).rejects.toThrow()
    const starting = call('start')
    channel().baseUrl = baseUrl + '/changed'
    await expect(starting).rejects.toThrow('local_endpoint_changed')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('validates desktop-only launch parameters and round-trips atomic options without clobbering siblings', async () => {
    const changed = vi.fn()
    expect((await controlLocalRuntime({ action: 'chooseGenerationProgram' }, changed)).executable).toBe(generationExecutable)
    expect(storedLocalRuntime(generationSettings, baseUrl)).toEqual({ localRuntime: generationSettings })
    expect(storedLocalRuntime(generationSettings, 'http://remote.example')).toEqual({ localRuntimeUnavailable: true })
    expect(storedLocalRuntime({ ...generationSettings, executable: 'relative.exe' }, baseUrl)).toEqual({ localRuntimeUnavailable: true })
    const modelId = 'movie'
    const update = { action: 'saveGenerationModel', model: modelId, baseUrl, provider }
    await expect(controlLocalRuntime({ ...update, options: { kind: 'model3d', enabled: true } }, changed)).rejects.toThrow('local_model_options_invalid')
    expect(() => readLocalRequest({ ...update, options: { kind: 'video', enabled: true, size: '1x1' } })).toThrow('local_model_options_invalid')
    const options = { kind: 'video', enabled: false, resolution: '720p', locked: true, seed: 0 }
    await controlLocalRuntime({ ...update, options }, changed)
    expect(changed).toHaveBeenCalledOnce()
    const next = { ...channel() }
    applyLocalRuntimeUpdate(next, channel(), { provider, localRuntime: { engine: 'generation', generationProtocol: 'openai', startup: 'connect' } })
    expect(next.localRuntime?.generationModels).toEqual({ ...generationSettings.generationModels, movie: options })
    expect(next.localRuntime?.executable).toBeUndefined()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('stores mixed workflows on one service and never accepts a missing template as a default HTTP route', async () => {
    const settings: LocalRuntimeSettings = { engine: 'generation', startup: 'connect', generationProtocol: 'comfyui', generationModels: {} }
    channel().localRuntime = settings
    const media = { protocol: 'comfyui', version: 'v1', graph: {
      '1': { class_type: 'Text', inputs: { text: '' }, _meta: { extension: ['keep'] } },
      '2': { class_type: 'Output', inputs: { source: ['1', 0] } },
    }, bindings: { prompt: ['1', 'text'] }, output: { node: '2' } }
    const changed = vi.fn()
    for (const kind of ['image', 'video', 'audio', 'model3d']) {
      const update = { action: 'saveGenerationModel', provider, baseUrl, model: kind }
      const options = { kind, enabled: true }
      await expect(controlLocalRuntime({ ...update, options }, changed)).rejects.toThrow('local_model_options_invalid')
      await controlLocalRuntime({ ...update, options: { ...options, media } }, changed)
    }
    expect(changed).toHaveBeenCalledTimes(4)
    const saved = channel().localRuntime!
    expect(Object.keys(saved.generationModels!)).toEqual(['image', 'video', 'audio', 'model3d'])
    expect(storedLocalRuntime(saved, baseUrl)).toEqual({ localRuntime: saved })
    expect(saved.generationModels!.audio!.media).toEqual(media)
    expect(storedLocalRuntime({ ...settings, generationModels: { a: { kind: 'live', enabled: true } } }, baseUrl))
      .toEqual({ localRuntimeUnavailable: true })
    expect(spawn).not.toHaveBeenCalled()
  })
})
